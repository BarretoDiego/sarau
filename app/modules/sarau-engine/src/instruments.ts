import type { DrumPiece, EngineEvent, InstrumentVoice, InstrumentZone } from './commands';
import type { SarauEngineNativeModule } from './SarauEngineModule';

/** What these helpers need from the native module (also satisfied by test doubles). */
export type EngineCommandSink = Pick<SarauEngineNativeModule, 'command'>;

/** First pad of the instrument drums (8 pieces: kick, snare, closed hat, open hat, floor tom, rack tom, clap, crash). */
export const INSTRUMENT_DRUM_PAD = 128;
/** First melodic pad; voice `v` (order below) note `n` (36–83) is `144 + v * 48 + n - 36`. */
export const INSTRUMENT_MELODIC_PAD = 144;
export const INSTRUMENT_MELODIC_VOICES: readonly Exclude<InstrumentVoice, 'drums'>[] = [
  'piano',
  'nylon',
  'steel',
  'electric',
  'bass',
  'strings',
];
/** Pieces in pad order. */
export const INSTRUMENT_DRUM_PIECES: readonly DrumPiece[] = ['kick', 'snare', 'closedHat', 'openHat', 'floorTom', 'rackTom', 'clap', 'crash'];
/** GM fallback for zones without `piece`. */
export const INSTRUMENT_DRUM_NOTES: readonly (readonly number[])[] = [[36], [38], [42], [46], [41, 43], [45, 48, 50], [39, 37], [49, 57]];

/** Job id (> 0) or a negative `SsaStatus` (message in `lastError()`). */
export function loadInstrumentZones(mod: EngineCommandSink, voice: InstrumentVoice, zones: InstrumentZone[]): number {
  return mod.command(JSON.stringify({ type: 'loadInstrumentZones', voice, zones }), -1);
}

/** Job id (> 0) or a negative `SsaStatus`. */
export function resetInstrumentVoice(mod: EngineCommandSink, voice: InstrumentVoice): number {
  return mod.command(JSON.stringify({ type: 'resetInstrumentVoice', voice }), -1);
}

export type PreviewOptions = { startSecs?: number; maxSecs?: number };

/** Job id (> 0) or a negative `SsaStatus`. A new preview cuts the previous one. */
export function previewPlay(mod: EngineCommandSink, path: string, options: PreviewOptions = {}): number {
  return mod.command(JSON.stringify({ type: 'previewPlay', path, ...options }), -1);
}

export function previewStop(mod: EngineCommandSink): number {
  return mod.command(JSON.stringify({ type: 'previewStop' }), -1);
}

export type InstrumentVoiceEvent = Extract<
  EngineEvent,
  { type: 'instrumentVoiceReady' | 'instrumentVoiceFailed' | 'instrumentVoiceReset' }
>;
export type PreviewEvent = Extract<EngineEvent, { type: 'previewStarted' | 'previewEnded' }>;

export function isInstrumentVoiceEvent(event: EngineEvent): event is InstrumentVoiceEvent {
  return event.type === 'instrumentVoiceReady' || event.type === 'instrumentVoiceFailed' || event.type === 'instrumentVoiceReset';
}

export function isPreviewEvent(event: EngineEvent): event is PreviewEvent {
  return event.type === 'previewStarted' || event.type === 'previewEnded';
}

/** The instrument pad of a melodic voice note (36–83), or null outside the range. */
export function instrumentNotePad(voice: Exclude<InstrumentVoice, 'drums'>, note: number): number | null {
  const v = INSTRUMENT_MELODIC_VOICES.indexOf(voice);
  if (v < 0 || !Number.isInteger(note) || note < 36 || note > 83) return null;
  return INSTRUMENT_MELODIC_PAD + v * 48 + note - 36;
}
