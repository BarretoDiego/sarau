import { NativeModule, requireOptionalNativeModule } from 'expo';
import type { OutputChange } from './output-change';

/** One deck as reported by the native module (raw engine telemetry, no metadata). */
export type NativeDeckSnapshot = {
  loaded: boolean;
  playing: boolean;
  keylock: boolean;
  loopActive: boolean;
  ended: boolean;
  pfl: boolean;
  /** Deck followed by SYNC, -1 when not synced. */
  syncedTo: number;
  positionSecs: number;
  durationSecs: number;
  rate: number;
  tempo: number;
  /** 0 without a beatgrid. */
  effectiveBpm: number;
  /** -1 without a loop. */
  loopStartSecs: number;
  loopEndSecs: number;
  /** -1 for empty slots; always 8 entries. */
  hotCues: number[];
  vu: number;
};

export type NativeSnapshot = {
  decks: NativeDeckSnapshot[];
  /** Engine frame clock; base for `atFrame` scheduling. */
  frame: number;
  sampleRate: number;
  running: boolean;
  masterVu: number;
  cueVu: number;
  padsVu: number;
  dspLoad: number;
  limiterGain: number;
  crossfader: number;
  xruns: number;
  streamErrors: number;
  activeVoices: number;
  /** Pattern clock (cycles) at `frame`, -1 when no pattern plays. */
  cycle?: number;
};

export type NativeOutputInfo = {
  running: boolean;
  sampleRate: number;
  channels: number;
  bufferFrames: number;
  routing: 'masterOnly' | 'splitMono' | 'fourChannel';
  xruns: number;
  streamErrors: number;
  deviceName: string;
};

export type NativePeaks = {
  /** Peak bins per second of audio. */
  rate: number;
  /** Float32 little-endian, one value per bin, 0..1. */
  low: ArrayBuffer;
  mid: ArrayBuffer;
  high: ArrayBuffer;
  overall: ArrayBuffer;
};

export type StartOptions = {
  routing?: 'masterOnly' | 'splitMono' | 'fourChannel';
  /** Device buffer in frames; 0 = platform default (iOS: preferred IO buffer of ~5 ms). */
  bufferFrames?: number;
  /** Engine dimensions, used when the engine is created (first call). */
  decks?: number;
  /** Cheaper keylock (phones). */
  economy?: boolean;
};

type SarauEngineEvents = {
  /** ~60 Hz while observed. */
  onSnapshot: (snapshot: NativeSnapshot) => void;
  /** One engine event (JSON line, see `EngineEvent`). */
  onEngineEvent: (payload: { json: string }) => void;
  /** Audio session interrupted / route changed; the output was restarted when possible. See `outputChangeStoppedPlayback`. */
  onOutputChange: (payload: OutputChange) => void;
};

/**
 * Native module `SarauEngine` (Swift `SarauEngineModule`, Kotlin `SarauEngineModule`):
 * a thin mirror of the C ABI of `ssa-ffi`. Status-returning calls give `0` / a job id (> 0)
 * on success and a negative `SsaStatus` on failure (message in `lastError()`).
 */
export declare class SarauEngineNativeModule extends NativeModule<SarauEngineEvents> {
  start(options: StartOptions): Promise<NativeOutputInfo>;
  setCueRouting(routing: NativeOutputInfo['routing']): Promise<Pick<NativeOutputInfo, 'running' | 'routing'>>;
  stop(): Promise<void>;
  /** Stops transport and active voices without unloading tracks (Android). */
  silence?(): number;
  command(json: string, atFrame: number): number;
  scratch(deck: number, rate: number): number;
  scratchMove(deck: number, deltaSecs: number): number;
  jog(deck: number, bend: number): number;
  crossfader(value: number): number;
  padOn(pad: number, velocity: number, atFrame: number): number;
  padOff(pad: number, atFrame: number): number;
  loadDeckFile(deck: number, path: string, bpm: number, firstBeatSecs: number): number;
  loadPadFile(pad: number, path: string, startSecs: number, endSecs: number): number;
  /** Downloads `url` once into the app cache (keyed by `cacheKey`) and resolves the local path. */
  downloadToCache(url: string, headers: Record<string, string>, cacheKey: string): Promise<string>;
  pollEvents(): string[];
  snapshot(): NativeSnapshot | null;
  /** Peak bins per second of the deck's analysis, 0 while not analysed. */
  getPeaksRate(deck: number): number;
  /** Float32 little-endian peaks of one band (0 low, 1 mid, 2 high, 3 overall); empty when not analysed. */
  getPeaksBand(deck: number, band: number): ArrayBuffer;
  outputInfo(): NativeOutputInfo;
  lastError(): string;

  // Live coding (ssa-pattern). Scheduling, stop, sound maps and cps go through `command`
  // (`patternSchedule`, `patternStop`, `patternStopAll`, `patternSetSoundMap`, `patternSetCps`).
  /** 0 when the document is valid, else a negative status (message in `lastError()`). */
  patternValidate(astJson: string): number;
  /** JSON array of `PatternHap`; `begin`/`end` are exact rationals ("3/4"). Null on error. */
  patternQuery(astJson: string, begin: string, end: string, onsetsOnly: boolean): string | null;
  /** JSON `MiniParseResult`. */
  patternParseMini(src: string): string | null;
  patternPrintCode(astJson: string): string | null;
  /** Cycle at the engine's current frame, -1 when no pattern plays. */
  patternCurrentCycle(): number;
}

/** The native module, or null when the app was built without it (Expo Go, web, demo builds). */
export function loadSarauEngineModule(): SarauEngineNativeModule | null {
  try {
    return requireOptionalNativeModule<SarauEngineNativeModule>('SarauEngine');
  } catch {
    return null;
  }
}
