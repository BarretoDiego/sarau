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

/** Instrument voice whose pads an Acervo instrument can replace (`docs/instrument-zones.md` §2). */
/** Drum pieces in pad order (pads 128..135). */
export type DrumPiece = 'kick' | 'snare' | 'closedHat' | 'openHat' | 'floorTom' | 'rackTom' | 'clap' | 'crash';

export type InstrumentVoice = 'piano' | 'nylon' | 'steel' | 'electric' | 'bass' | 'strings' | 'drums';

/**
 * One sample zone of `loadInstrumentZones`: a server zone (`GET /v1/items/{id}/instrument`)
 * plus the local `path` of its downloaded blob. Extra server fields (`itemId`, `sha256`, …)
 * are accepted and ignored.
 */
export type InstrumentZone = {
  path: string;
  lokey: number;
  hikey: number;
  rootKey: number;
  /** Default 1. */
  lovel?: number;
  /** Default 127. */
  hivel?: number;
  /** Default 0. */
  tuneCents?: number;
  /** Default 0. */
  gainDb?: number;
  /** Drum piece from the server; wins over the GM note map. `ride`/`other` have no pad. */
  piece?: DrumPiece | 'ride' | 'other' | null;
  /** Sustain looping for gate-mode (melodic) pads; `one_shot` ignores note-off. */
  loopMode?: 'no_loop' | 'one_shot' | 'loop_continuous' | 'loop_sustain' | null;
  /** Loop `[loopStart, loopEnd)` in sample frames. */
  loopStart?: number | null;
  loopEnd?: number | null;
  /** Round-robin: zones of the same key/velocity slot with `seqLength > 1` (or different rand ranges) rotate per hit, up to 4. */
  seqPosition?: number;
  seqLength?: number;
  randLo?: number;
  randHi?: number;
  [extra: string]: unknown;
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
  /** `maxRange` (fraction, e.g. 0.08): refused (error) when even half/double time needs more pitch. */
  | { type: 'sync'; deck: number; master?: number; maxRange?: number }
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
  /** Builds the synthesised drums and melodic voices (pads 128–431). */
  | { type: 'prepareInstruments' }
  // Acervo instruments (pads 128–143 drums, 144+ melodic) and library preview
  /** Returns a job id; answers `instrumentVoiceReady` / `instrumentVoiceFailed` / `loadSuperseded`. */
  | { type: 'loadInstrumentZones'; voice: InstrumentVoice; zones: InstrumentZone[] }
  /** Returns a job id; answers `instrumentVoiceReset`. */
  | { type: 'resetInstrumentVoice'; voice: InstrumentVoice }
  /** Returns a job id; answers `previewStarted` then `previewEnded`. `maxSecs` default 12 (max 60). */
  | { type: 'previewPlay'; path: string; startSecs?: number; maxSecs?: number }
  | { type: 'previewStop' }
  // Recording: post-limiter master → 24-bit WAV at the engine rate (`'wav'` = `'wav24'`; FLAC is not supported yet).
  /**
   * Returns a job id; `recordStarted` is queued before it returns. Fails with `busy` while recording
   * and with `media` when `path` already exists (a take never overwrites another).
   */
  | { type: 'recordStart'; path: string; format?: 'wav24' | 'wav' }
  /**
   * Returns the recording's job id; answers `recordStopped` (or `recordFailed`) with the same
   * `reason`. The native module sends `reason: 'background'` itself when the app leaves the foreground.
   */
  | { type: 'recordStop'; reason?: 'user' | 'background' }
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
  /** A newer load for the same deck (`deck`) or instrument voice (`target: 'instrument'`, `voice`) won. */
  | { type: 'loadSuperseded'; job: number; deck?: number; target?: 'instrument'; voice?: InstrumentVoice }
  /**
   * The voice now plays the Acervo samples. `zones` = zones in use (one velocity layer per
   * note, plus round-robin variants), `pads` = pads replaced, `files` = distinct files decoded,
   * `bytes` = decoded audio held, `roundRobin` = most alternatives on one pad.
   */
  | { type: 'instrumentVoiceReady'; job: number; voice: InstrumentVoice; zones: number; pads: number; files: number; bytes: number; roundRobin: number }
  | { type: 'instrumentVoiceFailed'; job: number; voice: InstrumentVoice; message: string }
  /** `resetInstrumentVoice` done: the synthesised sound is back. */
  | { type: 'instrumentVoiceReset'; job: number; voice: InstrumentVoice }
  | { type: 'previewStarted'; job: number; durationSecs: number; sampleRate: number }
  /** `end`: played out; `stopped`: `previewStop` or cut by a newer preview; `error`: see `message`. */
  | { type: 'previewEnded'; job: number; reason: 'end' | 'stopped' | 'error'; message?: string }
  | { type: 'recordStarted'; job: number; path: string; sampleRate: number; format: 'wav24' }
  /**
   * `overruns` = frames lost to a full ring (0 normally); `limitReached` = stopped at the 4 GiB WAV limit.
   * `reason`: `user`/`background` (the `recordStop` that ended it), `limit`, `shutdown` (engine freed)
   * or `engine` (the tap closed on its own).
   */
  | { type: 'recordStopped'; job: number; path: string; durationSecs: number; frames: number; bytes: number; overruns: number; limitReached: boolean; reason: RecordStopReason }
  /** Write error; what was written up to then is kept and finalised. */
  | { type: 'recordFailed'; job: number; path: string; message: string; durationSecs: number; reason: RecordStopReason }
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

/** Why a recording ended (`recordStopped.reason` / `recordFailed.reason`). */
export type RecordStopReason = 'user' | 'background' | 'limit' | 'error' | 'shutdown' | 'engine';
