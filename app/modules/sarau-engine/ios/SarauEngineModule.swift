// Expo module `SarauEngine`: thin mirror of the ssa-ffi C ABI (see src/SarauEngineModule.ts).
// The TypeScript wrapper (`createNativeSarauEngine`) maps it to the app's `SarauEngine`.

import CryptoKit
import ExpoModulesCore
import Foundation

struct SarauStartOptions: Record {
  @Field var routing: String = "masterOnly"
  @Field var bufferFrames: Int = 0
  @Field var decks: Int = 4
  @Field var economy: Bool = false
}

public class SarauEngineModule: Module {
  /// Start/stop/restart can block (device open, waiting for the audio thread): never on JS or main.
  private let control = DispatchQueue(label: "org.selfstream.sarau.engine.control")
  private let telemetry = DispatchQueue(label: "org.selfstream.sarau.engine.telemetry", qos: .userInteractive)
  private let lock = NSLock()
  private var bridge: SarauEngineBridge?
  private let session = AudioSessionController()
  private var routing: SarauRouting = .masterOnly
  private var bufferFrames: UInt32 = 0
  private var decks: UInt32 = 4
  private var economy = false
  private var wantRunning = false
  private var moduleError = ""
  private var observed = Set<String>()
  private var timer: DispatchSourceTimer?

  public func definition() -> ModuleDefinition {
    Name("SarauEngine")

    Events("onSnapshot", "onEngineEvent", "onOutputChange")

    AsyncFunction("start") { (options: SarauStartOptions) throws -> [String: Any] in
      self.lock.lock()
      self.routing = SarauRouting(rawValue: options.routing) ?? .masterOnly
      self.bufferFrames = UInt32(clamping: max(0, options.bufferFrames))
      self.decks = UInt32(clamping: min(4, max(1, options.decks)))
      self.economy = options.economy
      self.lock.unlock()
      let engine = try self.engine()
      self.wantRunning = true
      if (engine.outputInfo()["running"] as? Bool) == true {
        return engine.outputInfo()
      }
      try self.openOutput(engine)
      return engine.outputInfo()
    }.runOnQueue(control)

    AsyncFunction("stop") {
      self.wantRunning = false
      try self.currentBridge()?.stop()
    }.runOnQueue(control)

    AsyncFunction("setCueRouting") { (name: String) throws -> [String: Any] in
      guard let requested = SarauRouting(rawValue: name) else {
        throw SarauEngineError(code: SSA_ERR_DEVICE_CODE, message: "invalid cue routing")
      }
      guard let engine = self.currentBridge() else {
        return ["running": false, "routing": self.routing.rawValue]
      }
      let before = engine.outputInfo()
      guard (before["running"] as? Bool) == true, (before["routing"] as? String) != name else { return before }
      if engine.command("{\"type\":\"setCueRouting\",\"routing\":\"\(requested.rawValue)\"}", atFrame: -1) == 0 {
        self.routing = requested
      }
      return engine.outputInfo()
    }.runOnQueue(control)

    Function("command") { (json: String, atFrame: Double) -> Int in
      let command = Self.commandObject(json)
      let result = self.call(startsAudio: Self.startsAudio(command)) { Int($0.command(json, atFrame: Int64(atFrame))) }
      if command?["type"] as? String == "silence" { self.yieldPlayback() }
      return result
    }
    Function("scratch") { (deck: Int, rate: Double) -> Int in
      self.call { Int($0.scratch(deck: Self.index(deck), rate: rate)) }
    }
    Function("scratchMove") { (deck: Int, deltaSecs: Double) -> Int in
      self.call { Int($0.scratchMove(deck: Self.index(deck), deltaSecs: deltaSecs)) }
    }
    Function("jog") { (deck: Int, bend: Double) -> Int in
      self.call { Int($0.jog(deck: Self.index(deck), bend: bend)) }
    }
    Function("crossfader") { (value: Double) -> Int in
      self.call { Int($0.crossfader(Float(value))) }
    }
    Function("padOn") { (pad: Int, velocity: Double, atFrame: Double) -> Int in
      self.call(startsAudio: true) { Int($0.padOn(pad: Self.index(pad), velocity: Float(velocity), atFrame: Int64(atFrame))) }
    }
    Function("padOff") { (pad: Int, atFrame: Double) -> Int in
      self.call { Int($0.padOff(pad: Self.index(pad), atFrame: Int64(atFrame))) }
    }
    Function("loadDeckFile") { (deck: Int, path: String, bpm: Double, firstBeatSecs: Double) -> Int in
      self.call { Int($0.loadDeckFile(deck: Self.index(deck), path: Self.filePath(path), bpm: bpm, firstBeatSecs: firstBeatSecs)) }
    }
    Function("loadPadFile") { (pad: Int, path: String, startSecs: Double, endSecs: Double) -> Int in
      self.call { Int($0.loadPadFile(pad: Self.index(pad), path: Self.filePath(path), startSecs: startSecs, endSecs: endSecs)) }
    }

    AsyncFunction("downloadToCache") { (url: String, headers: [String: String], cacheKey: String, promise: Promise) in
      self.download(url: url, headers: headers, cacheKey: cacheKey, promise: promise)
    }

    Function("pollEvents") { () -> [String] in
      self.currentBridge()?.pollEvents() ?? []
    }
    Function("snapshot") { () -> [String: Any]? in
      self.currentBridge()?.snapshot()
    }
    Function("getPeaksRate") { (deck: Int) -> Double in
      self.currentBridge()?.peaksRate(deck: Self.index(deck)) ?? 0
    }
    Function("getPeaksBand") { (deck: Int, band: Int) -> ArrayBuffer in
      let values = self.currentBridge()?.peaks(deck: Self.index(deck), band: Self.index(band)) ?? []
      return values.withUnsafeBytes { raw -> ArrayBuffer in
        guard let base = raw.baseAddress, raw.count > 0 else { return ArrayBuffer(size: 0) }
        return ArrayBuffer.copy(of: base, count: raw.count)
      }
    }
    Function("outputInfo") { () -> [String: Any] in
      self.currentBridge()?.outputInfo() ?? ["running": false, "routing": self.routing.rawValue]
    }
    Function("lastError") { () -> String in
      let message = SarauEngineBridge.lastError()
      return message.isEmpty ? self.moduleError : message
    }

    // Live coding: stateless helpers (no engine needed) + clock. Scheduling: `command` JSON.
    Function("patternValidate") { (astJson: String) -> Int in
      Int(SarauEngineBridge.patternValidate(astJson))
    }
    Function("patternQuery") { (astJson: String, begin: String, end: String, onsetsOnly: Bool) -> String? in
      SarauEngineBridge.patternQuery(astJson, begin: begin, end: end, onsetsOnly: onsetsOnly)
    }
    Function("patternParseMini") { (src: String) -> String? in
      SarauEngineBridge.patternParseMini(src)
    }
    Function("patternPrintCode") { (astJson: String) -> String? in
      SarauEngineBridge.patternPrintCode(astJson)
    }
    Function("patternCurrentCycle") { () -> Double in
      self.currentBridge()?.patternCurrentCycle() ?? -1
    }

    OnStartObserving("onSnapshot") { self.observe("onSnapshot", true) }
    OnStopObserving("onSnapshot") { self.observe("onSnapshot", false) }
    OnStartObserving("onEngineEvent") { self.observe("onEngineEvent", true) }
    OnStopObserving("onEngineEvent") { self.observe("onEngineEvent", false) }

    // Same policy as Android: the app silences playback when it leaves the foreground, so a
    // master recording would only collect silence nobody can see or stop. Finalise the WAV now;
    // JS gets `recordStopped` with reason "background" and tells the user on return. The command
    // fails harmlessly when nothing is recording.
    OnAppEntersBackground {
      _ = self.currentBridge()?.command("{\"type\":\"recordStop\",\"reason\":\"background\"}", atFrame: -1)
    }

    OnDestroy {
      self.stopTimer()
      self.session.stopObserving()
      self.control.sync {
        self.wantRunning = false
        self.lock.lock()
        let engine = self.bridge
        self.bridge = nil
        self.lock.unlock()
        try? engine?.stop()
        self.session.deactivate()
      }
    }
  }

  // MARK: Engine lifetime

  private static func index(_ value: Int) -> UInt32 {
    UInt32(exactly: value) ?? UInt32.max // out of range → SSA_ERR_INVALID_ARGUMENT from Rust
  }

  private static func filePath(_ path: String) -> String {
    if path.hasPrefix("file://"), let url = URL(string: path) { return url.path }
    return path
  }

  private func currentBridge() -> SarauEngineBridge? {
    lock.lock()
    defer { lock.unlock() }
    return bridge
  }

  /// Creates the engine on first use, after activating the audio session so the engine
  /// runs at the session's sample rate.
  private func engine() throws -> SarauEngineBridge {
    lock.lock()
    defer { lock.unlock() }
    if let bridge { return bridge }
    let rate = try session.activate()
    let created = try SarauEngineBridge(sampleRate: UInt32(rate.rounded()), decks: decks, economy: economy)
    bridge = created
    session.onChange = { [weak self] change in
      self?.control.async { self?.handle(change) }
    }
    session.startObserving()
    return created
  }

  /// Runs a status-returning call, creating the engine if needed (SSA_ERR_DEVICE if impossible).
  /// `startsAudio` calls first take playback from other apps (see AudioSessionController).
  private func call(startsAudio: Bool = false, _ body: (SarauEngineBridge) -> Int) -> Int {
    do {
      let engine = try self.engine()
      if startsAudio { try session.setExclusive(true) }
      return body(engine)
    } catch {
      moduleError = "\(error)"
      return Int(SSA_ERR_DEVICE_CODE)
    }
  }

  /// Lets other apps play again once Sarau is silent; the output keeps running mixable.
  private func yieldPlayback() {
    try? session.setExclusive(false)
  }

  private static func commandObject(_ json: String) -> [String: Any]? {
    guard let data = json.data(using: .utf8) else { return nil }
    return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
  }

  /// Commands that make sound, mirroring the Android module's audio-focus list.
  private static func startsAudio(_ command: [String: Any]?) -> Bool {
    switch command?["type"] as? String {
    case "play", "cuePress", "jumpHotCue", "scratchStart", "patternSchedule", "padOn":
      return true
    case "noteRepeat":
      guard let pad = command?["pad"] else { return false }
      return !(pad is NSNull)
    default:
      return false
    }
  }

  private func openOutput(_ engine: SarauEngineBridge) throws {
    let frames = bufferFrames > 0 ? bufferFrames : 0
    do {
      try engine.start(routing: routing, bufferFrames: frames)
    } catch let error as SarauEngineError where frames > 0 {
      // Some routes refuse a fixed buffer size; fall back to the session's IO buffer.
      _ = error
      try engine.start(routing: routing, bufferFrames: 0)
    }
  }

  // MARK: Interruptions and route changes (control queue)

  private func handle(_ change: AudioSessionController.Change) {
    guard let engine = currentBridge() else { return }
    switch change {
    case .interruptionBegan:
      _ = engine.command("{\"type\":\"silence\"}", atFrame: -1)
      try? engine.stop()
      yieldPlayback()
      emitOutputChange(reason: "interruptionBegan", running: false)
    case .interruptionEnded(let shouldResume):
      if wantRunning && shouldResume {
        restart(engine, reason: "interruptionEnded")
      } else {
        emitOutputChange(reason: "interruptionEnded", running: false)
      }
    case .routeChanged(let reason):
      // Headphones or a Bluetooth sink went away: pause instead of moving the mix to the
      // speaker (Apple's route-change guidance), then reopen the output on the new route.
      let routeLost = reason == "oldDeviceUnavailable"
      if routeLost {
        _ = engine.command("{\"type\":\"silence\"}", atFrame: -1)
        yieldPlayback()
      }
      if wantRunning {
        restart(engine, reason: routeLost ? "route-lost" : reason)
      } else if routeLost {
        emitOutputChange(reason: "route-lost", running: false)
      }
    case .mediaServicesReset:
      if wantRunning { restart(engine, reason: "mediaServicesReset") }
    }
  }

  private func restart(_ engine: SarauEngineBridge, reason: String) {
    try? engine.stop()
    do {
      let rate = try session.activate()
      if UInt32(rate.rounded()) != engine.sampleRate {
        // The engine's rate is fixed at creation; the new route must match it.
        throw SarauEngineError(code: SSA_ERR_DEVICE_CODE, message: "route sample rate \(Int(rate)) Hz differs from engine rate \(engine.sampleRate) Hz")
      }
      try openOutput(engine)
      emitOutputChange(reason: reason, running: true)
    } catch {
      moduleError = "\(error)"
      emitOutputChange(reason: reason, running: false, message: "\(error)")
    }
  }

  private func emitOutputChange(reason: String, running: Bool, message: String? = nil) {
    var body: [String: Any?] = ["reason": reason, "running": running]
    if let message { body["message"] = message }
    sendEvent("onOutputChange", body)
  }

  // MARK: Telemetry timer (~60 Hz)

  private func observe(_ event: String, _ on: Bool) {
    telemetry.async {
      if on { self.observed.insert(event) } else { self.observed.remove(event) }
      if self.observed.isEmpty { self.stopTimerLocked() } else { self.startTimerLocked() }
    }
  }

  private func startTimerLocked() {
    guard timer == nil else { return }
    let t = DispatchSource.makeTimerSource(queue: telemetry)
    t.schedule(deadline: .now(), repeating: .nanoseconds(16_666_667), leeway: .milliseconds(2))
    t.setEventHandler { [weak self] in self?.tick() }
    t.resume()
    timer = t
  }

  private func stopTimerLocked() {
    timer?.cancel()
    timer = nil
  }

  private func stopTimer() {
    telemetry.sync { self.stopTimerLocked() }
  }

  private func tick() {
    guard let engine = currentBridge() else { return }
    if observed.contains("onSnapshot"), var snapshot = engine.snapshot() {
      snapshot["cycle"] = engine.patternCurrentCycle()
      sendEvent("onSnapshot", snapshot)
    }
    for line in engine.pollEvents() {
      sendEvent("onEngineEvent", ["json": line])
    }
  }

  // MARK: Download cache for `url` track sources

  private func download(url: String, headers: [String: String], cacheKey: String, promise: Promise) {
    guard let remote = URL(string: url) else {
      promise.reject("ERR_SARAU_URL", "invalid track URL")
      return
    }
    let fm = FileManager.default
    let dir = fm.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("sarau-tracks", isDirectory: true)
    try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
    let digest = SHA256.hash(data: Data(cacheKey.utf8)).map { String(format: "%02x", $0) }.joined()
    if let cached = try? fm.contentsOfDirectory(atPath: dir.path).first(where: { $0.hasPrefix(digest + ".") }) {
      promise.resolve(dir.appendingPathComponent(cached).path)
      return
    }
    var request = URLRequest(url: remote)
    headers.forEach { request.setValue($0.value, forHTTPHeaderField: $0.key) }
    URLSession.shared.downloadTask(with: request) { tmp, response, error in
      // Never put the URL in messages: OpenSubsonic URLs carry credentials.
      if let error {
        promise.reject("ERR_SARAU_DOWNLOAD", "download failed: \((error as NSError).code)")
        return
      }
      let http = response as? HTTPURLResponse
      guard let tmp, let http, (200..<300).contains(http.statusCode) else {
        promise.reject("ERR_SARAU_DOWNLOAD", "download failed: HTTP \(http?.statusCode ?? 0)")
        return
      }
      let ext = Self.fileExtension(path: remote.pathExtension, mime: http.mimeType)
      let dest = dir.appendingPathComponent("\(digest).\(ext)")
      do {
        try fm.moveItem(at: tmp, to: dest)
        promise.resolve(dest.path)
      } catch {
        if fm.fileExists(atPath: dest.path) {
          promise.resolve(dest.path)
        } else {
          promise.reject("ERR_SARAU_DOWNLOAD", "cannot store the downloaded track")
        }
      }
    }.resume()
  }

  /// Extension hint for the decoder (symphonia probes the content, the extension helps).
  private static func fileExtension(path: String, mime: String?) -> String {
    let known = ["flac", "wav", "mp3", "ogg", "oga"]
    if known.contains(path.lowercased()) { return path.lowercased() }
    switch mime?.lowercased() {
    case "audio/flac", "audio/x-flac": return "flac"
    case "audio/wav", "audio/x-wav", "audio/wave": return "wav"
    case "audio/mpeg", "audio/mp3": return "mp3"
    case "audio/ogg", "application/ogg": return "ogg"
    default: return "audio"
    }
  }
}

/// `SSA_ERR_DEVICE` as an `Int32` constant usable in default arguments.
private let SSA_ERR_DEVICE_CODE: Int32 = -5
