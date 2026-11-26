// Swift wrapper over the C ABI of ssa-ffi (SarauEngine.xcframework, module SarauEngineFFI).
// No audio logic: every call forwards to Rust, which is internally synchronised, so the
// methods may be called from any thread.

import Foundation
import SarauEngineFFI

enum SarauRouting: String {
  case masterOnly, splitMono, fourChannel

  var code: UInt32 {
    switch self {
    case .masterOnly: return UInt32(SSA_ROUTING_MASTER_ONLY)
    case .splitMono: return UInt32(SSA_ROUTING_SPLIT_MONO)
    case .fourChannel: return UInt32(SSA_ROUTING_FOUR_CHANNEL)
    }
  }

  init(code: UInt32) {
    switch Int32(code) {
    case SSA_ROUTING_SPLIT_MONO: self = .splitMono
    case SSA_ROUTING_FOUR_CHANNEL: self = .fourChannel
    default: self = .masterOnly
    }
  }
}

struct SarauEngineError: Error, CustomStringConvertible {
  let code: Int32
  let message: String
  var description: String { "ssa-ffi error \(code): \(message)" }
}

final class SarauEngineBridge {
  private let handle: OpaquePointer
  let sampleRate: UInt32

  init(sampleRate: UInt32, decks: UInt32, economy: Bool) throws {
    var config = SsaConfig()
    _ = ssa_config_default(&config)
    config.sample_rate = sampleRate
    config.decks = decks
    // A–H occupy 128 slots, followed by the built-in drums and melodic instruments.
    config.pads = 432
    config.stretch_quality = UInt32(economy ? SSA_STRETCH_ECONOMY : SSA_STRETCH_HIGH)
    guard let engine = ssa_engine_new(&config) else {
      throw SarauEngineError(code: SSA_ERR_INVALID_ARGUMENT, message: SarauEngineBridge.lastError())
    }
    handle = engine
    var snap = SsaSnapshot()
    _ = ssa_snapshot(handle, &snap)
    self.sampleRate = snap.sample_rate
  }

  deinit {
    ssa_engine_free(handle)
  }

  static func lastError() -> String {
    var buffer = [CChar](repeating: 0, count: 1024)
    _ = ssa_last_error(&buffer, buffer.count)
    return String(cString: buffer)
  }

  private func check(_ code: Int32) throws {
    if code < 0 {
      throw SarauEngineError(code: code, message: SarauEngineBridge.lastError())
    }
  }

  // MARK: Output

  func start(routing: SarauRouting, bufferFrames: UInt32) throws {
    try check(ssa_engine_start(handle, routing.code, bufferFrames, nil))
  }

  func stop() throws {
    try check(ssa_engine_stop(handle))
  }

  func outputInfo() -> [String: Any] {
    var info = SsaOutputInfo()
    _ = ssa_output_info(handle, &info)
    let name = withUnsafeBytes(of: &info.device_name) { raw -> String in
      let bytes = raw.bindMemory(to: UInt8.self)
      let end = bytes.firstIndex(of: 0) ?? bytes.count
      return String(decoding: bytes[0..<end], as: UTF8.self)
    }
    return [
      "running": info.running != 0,
      "sampleRate": Int(info.sample_rate),
      "channels": Int(info.channels),
      "bufferFrames": Int(info.buffer_frames),
      "routing": SarauRouting(code: info.routing).rawValue,
      "xruns": Double(info.xruns),
      "streamErrors": Double(info.stream_errors),
      "deviceName": name,
    ]
  }

  // MARK: Commands (return the raw status / job id; JS reads `lastError` on failure)

  func command(_ json: String, atFrame: Int64) -> Int32 {
    json.withCString { ssa_engine_command_json(handle, $0, atFrame) }
  }

  func scratch(deck: UInt32, rate: Double) -> Int32 { ssa_deck_scratch(handle, deck, rate) }
  func scratchMove(deck: UInt32, deltaSecs: Double) -> Int32 { ssa_deck_scratch_move(handle, deck, deltaSecs) }
  func jog(deck: UInt32, bend: Double) -> Int32 { ssa_deck_jog(handle, deck, bend) }
  func crossfader(_ value: Float) -> Int32 { ssa_mixer_crossfader(handle, value) }
  func padOn(pad: UInt32, velocity: Float, atFrame: Int64) -> Int32 { ssa_pad_on(handle, pad, velocity, atFrame) }
  func padOff(pad: UInt32, atFrame: Int64) -> Int32 { ssa_pad_off(handle, pad, atFrame) }

  func loadDeckFile(deck: UInt32, path: String, bpm: Double, firstBeatSecs: Double) -> Int32 {
    path.withCString { ssa_deck_load_file(handle, deck, $0, bpm, firstBeatSecs) }
  }

  func loadPadFile(pad: UInt32, path: String, startSecs: Double, endSecs: Double) -> Int32 {
    path.withCString { ssa_pad_load_file(handle, pad, $0, startSecs, endSecs) }
  }

  // MARK: Events & telemetry

  private let eventLock = NSLock()
  private var eventBuffer = [CChar](repeating: 0, count: 64 * 1024)

  /// Pending engine events, one JSON object each.
  func pollEvents() -> [String] {
    eventLock.lock()
    defer { eventLock.unlock() }
    var lines: [String] = []
    while true {
      let n = ssa_poll_events(handle, &eventBuffer, eventBuffer.count)
      if n == SSA_ERR_BUFFER_TOO_SMALL {
        eventBuffer = [CChar](repeating: 0, count: eventBuffer.count * 4)
        continue
      }
      if n <= 0 { break }
      let text = String(cString: eventBuffer)
      lines.append(contentsOf: text.split(separator: "\n").map(String.init))
    }
    return lines
  }

  func snapshot() -> [String: Any]? {
    var snap = SsaSnapshot()
    guard ssa_snapshot(handle, &snap) == SSA_OK else { return nil }
    let count = Int(snap.deck_count)
    let decks: [[String: Any]] = withUnsafeBytes(of: &snap.decks) { raw in
      let all = raw.bindMemory(to: SsaDeckSnapshot.self)
      return (0..<min(count, all.count)).map { SarauEngineBridge.deckDictionary(all[$0]) }
    }
    return [
      "decks": decks,
      "frame": Double(snap.frame),
      "sampleRate": Int(snap.sample_rate),
      "running": snap.running != 0,
      "masterVu": Double(snap.master_vu),
      "cueVu": Double(snap.cue_vu),
      "padsVu": Double(snap.pads_vu),
      "dspLoad": Double(snap.dsp_load),
      "limiterGain": Double(snap.limiter_gain),
      "crossfader": Double(snap.crossfader),
      "xruns": Double(snap.xruns),
      "streamErrors": Double(snap.stream_errors),
      "activeVoices": Int(snap.active_voices),
    ]
  }

  private static func deckDictionary(_ d: SsaDeckSnapshot) -> [String: Any] {
    var cues = d.hot_cues
    let hotCues: [Double] = withUnsafeBytes(of: &cues) { Array($0.bindMemory(to: Double.self)) }
    return [
      "loaded": d.loaded != 0,
      "playing": d.playing != 0,
      "keylock": d.keylock != 0,
      "loopActive": d.loop_active != 0,
      "ended": d.ended != 0,
      "pfl": d.pfl != 0,
      "syncedTo": Int(d.synced_to),
      "positionSecs": d.position_secs,
      "durationSecs": d.duration_secs,
      "rate": d.rate,
      "tempo": d.tempo,
      "effectiveBpm": d.effective_bpm,
      "loopStartSecs": d.loop_start_secs,
      "loopEndSecs": d.loop_end_secs,
      "hotCues": hotCues,
      "vu": Double(d.vu),
    ]
  }

  /// Bins per second of the deck's waveform peaks, 0 while not analysed.
  func peaksRate(deck: UInt32) -> Double {
    var rate = 0.0
    let n = ssa_deck_peaks(handle, deck, UInt32(SSA_BAND_OVERALL), nil, 0, &rate)
    return n > 0 ? rate : 0
  }

  /// One band of peaks (`SSA_BAND_*`) as Float32 values; empty while not analysed.
  func peaks(deck: UInt32, band: UInt32) -> [Float] {
    let n = ssa_deck_peaks(handle, deck, band, nil, 0, nil)
    guard n > 0 else { return [] }
    var values = [Float](repeating: 0, count: Int(n))
    let copied = ssa_deck_peaks(handle, deck, band, &values, values.count, nil)
    return copied > 0 ? Array(values.prefix(Int(copied))) : []
  }

  // MARK: Live coding (ssa-pattern). Scheduling goes through `command` (patternSchedule, …).

  /// Cycle at the engine's current frame, -1 when no pattern plays.
  func patternCurrentCycle() -> Double { ssa_pattern_current_cycle(handle) }

  /// Takes ownership of a library string (nil stays nil).
  static func take(_ p: UnsafeMutablePointer<CChar>?) -> String? {
    guard let p else { return nil }
    defer { ssa_string_free(p) }
    return String(cString: p)
  }

  static func patternValidate(_ astJson: String) -> Int32 {
    astJson.withCString { ssa_pattern_validate($0) }
  }

  static func patternQuery(_ astJson: String, begin: String, end: String, onsetsOnly: Bool) -> String? {
    astJson.withCString { doc in
      begin.withCString { b in
        end.withCString { e in take(ssa_pattern_query(doc, b, e, onsetsOnly ? 1 : 0)) }
      }
    }
  }

  static func patternParseMini(_ src: String) -> String? {
    src.withCString { take(ssa_pattern_parse_mini($0)) }
  }

  static func patternPrintCode(_ astJson: String) -> String? {
    astJson.withCString { take(ssa_pattern_print_code($0)) }
  }
}
