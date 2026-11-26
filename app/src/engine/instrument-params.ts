/**
 * Ajustes de execução por voz de instrumento (volume, ataque, liberação; por peça na bateria).
 *
 * O motor ainda não tem um comando por voz, então o adaptador manda `setPadParams` para cada pad
 * da voz. `setPadParams` SUBSTITUI todos os parâmetros do pad, por isso aqui ficam os valores de
 * base do kit sintetizado (espelho de `engine/crates/ssa-ffi/src/instruments.rs`) e o mapeamento
 * nota → zona do contrato (`docs/instrument-zones.md` §2) para recalcular a afinação.
 * Quando o motor ganhar `setInstrumentVoiceParams`, este arquivo vira só a conversão de unidades.
 */
import type { InstrumentVoiceId, InstrumentZone } from './types.ts';

export type PadParamsValue = {
  gain: number;
  pitchSemitones: number;
  pan: number;
  chokeGroup: number;
  mode: 'oneShot' | 'gate';
  attackMs: number;
  releaseMs: number;
};

export type DrumPieceTweak = { volume: number; tuneSemitones: number };
export type VoiceTweak = {
  /** Multiplicador de volume (1 = original). */
  volume: number;
  /** Ataque em ms (null = original). */
  attackMs: number | null;
  /** Liberação em ms (null = original). */
  releaseMs: number | null;
  /** Só bateria: uma entrada por peça (0..7). */
  pieces?: readonly DrumPieceTweak[];
};

export const NEUTRAL_TWEAK: VoiceTweak = { volume: 1, attackMs: null, releaseMs: null };
export const NEUTRAL_PIECE: DrumPieceTweak = { volume: 1, tuneSemitones: 0 };

export const DRUM_START_PAD = 128;
export const DRUM_PIECE_COUNT = 8;
export const MELODIC_START_PAD = 144;
export const FIRST_MELODIC_NOTE = 36;
export const NOTES_PER_VOICE = 48;
export const MELODIC_VOICE_ORDER = ['piano', 'nylon', 'steel', 'electric', 'bass', 'strings'] as const;
const ANCHORS = [44, 60, 76] as const;
const NOTES_PER_ANCHOR = 16;

const SYNTH_VOICE: Record<typeof MELODIC_VOICE_ORDER[number], { gain: number; releaseMs: number }> = {
  piano: { gain: 0.54, releaseMs: 100 },
  nylon: { gain: 0.52, releaseMs: 75 },
  steel: { gain: 0.52, releaseMs: 75 },
  electric: { gain: 0.46, releaseMs: 90 },
  bass: { gain: 0.59, releaseMs: 68 },
  strings: { gain: 0.45, releaseMs: 170 },
};
const HAT_CHOKE = 250;
const SYNTH_DRUMS: readonly { gain: number; pan: number }[] = [
  { gain: 0.86, pan: 0 }, { gain: 0.72, pan: 0 }, { gain: 0.54, pan: 0.25 }, { gain: 0.54, pan: 0.25 },
  { gain: 0.76, pan: -0.26 }, { gain: 0.72, pan: 0.22 }, { gain: 0.72, pan: 0 }, { gain: 0.48, pan: -0.22 },
];
/** Notas GM de cada peça, na ordem dos pads (contrato §2). */
export const DRUM_PIECE_NOTES: readonly (readonly number[])[] = [[36], [38], [42], [46], [41, 43], [45, 48, 50], [39, 37], [49, 57]];

export function isNeutralTweak(tweak: VoiceTweak): boolean {
  return tweak.volume === 1 && tweak.attackMs === null && tweak.releaseMs === null
    && (tweak.pieces ?? []).every(piece => piece.volume === 1 && piece.tuneSemitones === 0);
}

export function dbToGain(db: number) {
  return Math.pow(10, db / 20);
}

/** Zona que o motor usa para `note` (velocidade 100; senão a de `rootKey` mais próxima). */
export function zoneForNote(zones: readonly InstrumentZone[], note: number, velocity = 100): InstrumentZone | null {
  let best: InstrumentZone | null = null;
  for (const zone of zones) {
    if (note < zone.lokey || note > zone.hikey || velocity < zone.lovel || velocity > zone.hivel) continue;
    if (!best || zone.hivel > best.hivel) best = zone;
  }
  if (best) return best;
  for (const zone of zones) {
    if (!best || Math.abs(zone.rootKey - note) < Math.abs(best.rootKey - note)) best = zone;
  }
  return best;
}

function synthMelodicPitch(note: number) {
  const anchor = ANCHORS[Math.min(ANCHORS.length - 1, Math.floor((note - FIRST_MELODIC_NOTE) / NOTES_PER_ANCHOR))];
  return note - anchor;
}

/** Parâmetros de cada pad da voz, com o ajuste aplicado. `zones` null = timbre sintetizado. */
export function voicePadParams(voice: InstrumentVoiceId, zones: readonly InstrumentZone[] | null, tweak: VoiceTweak): { pad: number; params: PadParamsValue }[] {
  const clampMs = (value: number | null, fallback: number) => value === null || !Number.isFinite(value) ? fallback : Math.max(0, Math.min(4000, value));
  const volume = Number.isFinite(tweak.volume) ? Math.max(0, Math.min(2, tweak.volume)) : 1;
  if (voice === 'drums') {
    return SYNTH_DRUMS.map((base, piece) => {
      const pieceTweak = tweak.pieces?.[piece] ?? NEUTRAL_PIECE;
      const zone = zones ? DRUM_PIECE_NOTES[piece].map(note => zones.find(z => note >= z.lokey && note <= z.hikey)).find(Boolean) ?? null : null;
      const zoneGain = zone ? dbToGain(zone.gainDb) : base.gain;
      const zonePitch = zone ? zone.tuneCents / 100 : 0;
      return {
        pad: DRUM_START_PAD + piece,
        params: {
          gain: zoneGain * volume * Math.max(0, Math.min(2, pieceTweak.volume)),
          pitchSemitones: zonePitch + Math.max(-12, Math.min(12, pieceTweak.tuneSemitones)),
          pan: base.pan,
          chokeGroup: piece === 2 || piece === 3 ? HAT_CHOKE : 0,
          mode: 'oneShot',
          attackMs: clampMs(tweak.attackMs, 0.6),
          releaseMs: clampMs(tweak.releaseMs, 40),
        },
      };
    });
  }
  const index = MELODIC_VOICE_ORDER.indexOf(voice);
  const base = SYNTH_VOICE[voice];
  return Array.from({ length: NOTES_PER_VOICE }, (_, offset) => {
    const note = FIRST_MELODIC_NOTE + offset;
    const zone = zones ? zoneForNote(zones, note) : null;
    return {
      pad: MELODIC_START_PAD + index * NOTES_PER_VOICE + offset,
      params: {
        gain: (zone ? dbToGain(zone.gainDb) : base.gain) * volume,
        pitchSemitones: zone ? note - zone.rootKey + zone.tuneCents / 100 : synthMelodicPitch(note),
        pan: 0,
        chokeGroup: 0,
        mode: 'gate',
        attackMs: clampMs(tweak.attackMs, 1.2),
        releaseMs: clampMs(tweak.releaseMs, base.releaseMs),
      },
    };
  });
}
