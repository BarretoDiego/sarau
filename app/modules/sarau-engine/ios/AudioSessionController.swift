// AVAudioSession setup for the engine (audio-engine.md §4): playAndRecord + speaker +
// Bluetooth A2DP, ~5 ms IO buffer, 48 kHz preferred; interruptions and route changes are
// reported so the module can restart the output on the control thread.
//
// The session opens mixable, so launching Sarau or browsing its modes leaves other apps'
// playback (Vitrola, Music) untouched. It becomes exclusive only when the user starts a
// sound, the iOS counterpart of Android's lazy audio focus, and mixable again on silence.

import AVFoundation
import Foundation

final class AudioSessionController {
  enum Change {
    /// Phone call, Siri, another app took the session: output must stop.
    case interruptionBegan
    /// The interruption ended; `shouldResume` mirrors `AVAudioSession.InterruptionOptions.shouldResume`.
    case interruptionEnded(shouldResume: Bool)
    /// Headphones/USB interface plugged or unplugged, Bluetooth switched…
    case routeChanged(reason: String)
    /// mediaserverd restarted: everything must be rebuilt.
    case mediaServicesReset
  }

  static let preferredSampleRate: Double = 48_000
  static let preferredIOBufferDuration: TimeInterval = 0.005

  private var observers: [NSObjectProtocol] = []
  var onChange: ((Change) -> Void)?
  /// True while Sarau owns playback (other apps interrupted); false while it only mixes silence.
  private var exclusive = false
  /// Serializes category changes: commands arrive on the JS thread, route changes on the control queue.
  private let categoryLock = NSLock()

  /// Configures and activates the session. Returns the sample rate in effect.
  @discardableResult
  func activate() throws -> Double {
    let session = AVAudioSession.sharedInstance()
    categoryLock.lock()
    defer { categoryLock.unlock() }
    try applyCategory(session)
    try? session.setPreferredSampleRate(Self.preferredSampleRate)
    try? session.setPreferredIOBufferDuration(Self.preferredIOBufferDuration)
    try session.setActive(true)
    return session.sampleRate
  }

  /// Takes or yields playback. Taking it re-activates the now non-mixable session, which
  /// interrupts other apps; yielding keeps the output running but lets them play again.
  func setExclusive(_ on: Bool) throws {
    categoryLock.lock()
    defer { categoryLock.unlock() }
    guard on != exclusive else { return }
    let session = AVAudioSession.sharedInstance()
    exclusive = on
    do {
      try applyCategory(session)
      if on { try session.setActive(true) }
    } catch {
      exclusive = !on
      try? applyCategory(session)
      throw error
    }
  }

  private func applyCategory(_ session: AVAudioSession) throws {
    var options: AVAudioSession.CategoryOptions = [.defaultToSpeaker, .allowBluetoothA2DP]
    if !exclusive { options.insert(.mixWithOthers) }
    try session.setCategory(.playAndRecord, mode: .default, options: options)
  }

  func deactivate() {
    categoryLock.lock()
    exclusive = false
    categoryLock.unlock()
    try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
  }

  /// Device buffer in frames that matches the session's IO buffer (0 if unknown).
  var ioBufferFrames: UInt32 {
    let session = AVAudioSession.sharedInstance()
    let frames = (session.ioBufferDuration * session.sampleRate).rounded()
    return frames > 0 && frames < 16_384 ? UInt32(frames) : 0
  }

  func startObserving() {
    guard observers.isEmpty else { return }
    let center = NotificationCenter.default
    let session = AVAudioSession.sharedInstance()
    observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: session, queue: nil) { [weak self] note in
      guard
        let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
        let type = AVAudioSession.InterruptionType(rawValue: raw)
      else { return }
      switch type {
      case .began:
        self?.onChange?(.interruptionBegan)
      case .ended:
        let opts = (note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt).map(AVAudioSession.InterruptionOptions.init) ?? []
        self?.onChange?(.interruptionEnded(shouldResume: opts.contains(.shouldResume)))
      @unknown default:
        break
      }
    })
    observers.append(center.addObserver(forName: AVAudioSession.routeChangeNotification, object: session, queue: nil) { [weak self] note in
      guard
        let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
        let reason = AVAudioSession.RouteChangeReason(rawValue: raw)
      else { return }
      switch reason {
      case .newDeviceAvailable: self?.onChange?(.routeChanged(reason: "newDeviceAvailable"))
      case .oldDeviceUnavailable: self?.onChange?(.routeChanged(reason: "oldDeviceUnavailable"))
      case .override: self?.onChange?(.routeChanged(reason: "override"))
      case .routeConfigurationChange: self?.onChange?(.routeChanged(reason: "routeConfigurationChange"))
      default: break // category changes and wake-from-sleep don't need a restart
      }
    })
    observers.append(center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: session, queue: nil) { [weak self] _ in
      self?.onChange?(.mediaServicesReset)
    })
  }

  func stopObserving() {
    observers.forEach(NotificationCenter.default.removeObserver)
    observers.removeAll()
  }

  deinit {
    stopObserving()
  }
}
