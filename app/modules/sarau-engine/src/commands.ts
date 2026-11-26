/**
 * JSON command encoding accepted by `ssa_engine_command_json` (Rust: `engine/crates/ssa-ffi/src/command.rs`).
 * Keep both files in sync: the Rust side rejects unknown types and unknown fields.
 *
 * Indices: `deck` 0..3, `pad` = bank * 16 + index (0..127), hot cue `slot` 0..7.
 */
export type EqBandKind = 'peak' | 'lowShelf' | 'highShelf' | 'lowPass' | 'highPass';
export type EqBand = { kind: EqBandKind; freqHz: number; gainDb?: number; q?: number; enabled?: boolean };
/** Listening EQ (master or headphones), e.g. an AutoEq profile. */
export type EqPreset = { preampDb?: number; bands?: EqBand[] };

export type PadParams = {
  gain?: number;
  pitchSemitones?: number;
  pan?: number;
  chokeGroup?: number;
  mode?: 'oneShot' | 'gate';
  mono?: boolean;
  attackMs?: number;
  releaseMs?: number;
};

export type EngineCommand =
  // Decks
  | { type: 'play' | 'pause' | 'cue' | 'cuePress' | 'cueRelease'; deck: number }
  | { type: 'seek'; deck: number; secs: number }
  | { type: 'setTempo'; deck: number; ratio: number }
  | { type: 'setKeylock'; deck: number; on: boolean }
  | { type: 'jog'; deck: number; bend: number }
  | { type: 'scratchStart' | 'scratchEnd'; deck: number }
  | { type: 'scratch'; deck: number; rate: number }
  | { type: 'scratchMove'; deck: number; deltaSecs: number }
  | { type: 'setHotCue' | 'jumpHotCue' | 'clearHotCue'; deck: number; slot: number }
  | { type: 'loopBeats'; deck: number; beats: number }
  | { type: 'loopExit'; deck: number }
  | { type: 'beatJump'; deck: number; beats: number }
  | { type: 'sync'; deck: number; master?: number }
  | { type: 'unloadDeck'; deck: number }
  | { type: 'loadDeckFile'; deck: number; path: string; bpm?: number; firstBeatSecs?: number }
  // Mixer
  | { type: 'setTrim'; deck: number; gain: number }
  | { type: 'setTrim'; deck: number; db: number }
  | { type: 'setEq'; deck: number; low: number; mid: number; high: number }
  | { type: 'setFilter' | 'setFader'; deck: number; value: number }
  | { type: 'setPfl'; deck: number; on: boolean }
  | { type: 'setXfaderAssign'; deck: number; assign: 'a' | 'b' | 'thru' }
  | { type: 'setCrossfader' | 'setCueMix' | 'setCueVolume' | 'setMasterVolume' | 'setPadsVolume'; value: number }
  | { type: 'setCrossfaderCurve'; curve: 'smooth' | 'linear' | 'scratch' }
  | { type: 'setMasterEq' | 'setCueEq'; preset: EqPreset }
  | { type: 'setQuantize'; on: boolean }
  | { type: 'setCueRouting'; routing: 'masterOnly' | 'splitMono' | 'fourChannel' }
  // Pads
  | { type: 'loadPadFile'; pad: number; path: string; startSecs?: number; endSecs?: number }
  | { type: 'clearPad'; pad: number }
  | { type: 'setPadParams'; pad: number; params: PadParams }
  | { type: 'padOn'; pad: number; velocity: number }
  | { type: 'padOff'; pad: number }
  | { type: 'noteRepeat'; pad: number | null; intervalBeats?: number; swing?: number; velocity?: number }
  | { type: 'setBpm'; bpm: number }
  // Live coding (ssa-pattern); `ast` is a document `{ schema: 1, root }`.
  | { type: 'patternSchedule'; slot: number; ast: unknown; quantize?: 'now' | 'cycle' | 'bar'; restart?: boolean }
  | { type: 'patternStop'; slot: number }
  | { type: 'patternStopAll' }
  /** Sound name (or `name:n`) → pad index 0..15 within `bank`. */
  | { type: 'patternSetSoundMap'; bank: number; map: Record<string, number> }
  /** Also sets the engine BPM (cps × 240). */
  | { type: 'patternSetCps'; cps: number };

export type PatternSpan = { start: number; end: number };
/** One event of `patternQuery` (times are exact rationals as strings). */
export type PatternHap = {
  whole: { begin: string; end: string } | null;
  part: { begin: string; end: string };
  value: Record<string, number | string>;
  locations: PatternSpan[];
  nodeIds: string[];
};
export type MiniParseResult =
  | { ok: true; ast: { schema: number; root: unknown } }
  | { ok: false; error: { message: string; span: PatternSpan; line: number; col: number } };

/** Events read with `pollEvents` / `onEngineEvent` (one JSON object per line). */
export type EngineEvent =
  | { type: 'instrumentKitReady'; job: number }
  | { type: 'instrumentKitFailed'; job: number; message: string }
  | { type: 'deckLoaded'; job: number; deck: number; durationSecs: number; sampleRate: number; bpm: number | null; firstBeatSecs: number | null }
  | {
      type: 'deckAnalysis';
      job: number;
      deck: number;
      bpm: number | null;
      firstBeatSecs: number | null;
      beatConfidence: number | null;
      /** Camelot code, e.g. "8A". */
      key: string | null;
      keyName: string | null;
      loudnessLufs: number | null;
      truePeakDbtp: number;
      peaksRate: number;
      peaksCount: number;
    }
  | { type: 'padLoaded'; job: number; pad: number; durationSecs: number; sampleRate: number }
  | { type: 'loadFailed'; job: number; target: 'deck' | 'pad'; deck?: number; pad?: number; message: string }
  | { type: 'loadSuperseded'; job: number; deck: number }
  /** A pattern event handed to the engine (for live highlighting; `frame` = when it sounds). */
  | {
      type: 'patternEvent';
      slot: number;
      frame: number;
      begin: number;
      end: number;
      value: Record<string, number | string>;
      locations: PatternSpan[];
      nodeIds: string[];
    }
  /** `inst`/`track` outputs are not in the engine yet (reported once per slot). */
  | { type: 'unsupportedOutput'; slot: number; out: string }
  | { type: 'unknownSound'; slot: number; sound?: string; pad?: number; message?: string }
  | { type: 'patternQueueFull'; slot: number };

/** Status codes of the C ABI (`SSA_OK`, `SSA_ERR_*`). */
export const SsaStatus = {
  ok: 0,
  nullPointer: -1,
  invalidArgument: -2,
  invalidJson: -3,
  queueFull: -4,
  device: -5,
  notRunning: -6,
  alreadyRunning: -7,
  panic: -8,
  media: -9,
  busy: -10,
  bufferTooSmall: -11,
  utf8: -12,
} as const;
