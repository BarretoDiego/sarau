/**
 * Ajustes de execução por voz de instrumento (volume, ataque, liberação; por peça na bateria) e o
 * espelho do plano de zonas do motor (`engine/crates/ssa-ffi/src/zones.rs`, contrato
 * `docs/instrument-zones.md` §2).
 *
 * O motor não tem um comando por voz, então o adaptador manda `setPadParams` para cada pad da voz.
 * `setPadParams` SUBSTITUI todos os parâmetros do pad, por isso aqui ficam os valores de base:
 * - timbre sintetizado: espelho de `engine/crates/ssa-ffi/src/instruments.rs`;
 * - instrumento do Acervo: os parâmetros do plano do motor (modo, ataque, liberação, pan/choke da
 *   bateria). O deslocamento nota − rootKey + tune e o ganho `gainDb` de cada zona ficam em cada
 *   amostra do pad (o sampler soma o pitch do pad com o da amostra e multiplica os ganhos), então o
 *   ajuste manda SÓ o que o usuário mudou: ganho = volume do usuário, pitch = afinação da peça.
 *
 * `planVoiceZones` reproduz a escolha de zonas do motor e é a mesma regra usada para baixar só o
 * que toca (`library/instrument-cache.ts`). Os casos de `engine/crates/ssa-ffi/tests/fixtures/
 * zone-selection/` são conferidos pelos testes do Rust e do TypeScript.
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
/**
 * Ataque e liberação que o plano do motor dá aos pads com amostras do Acervo
 * (`InstrumentVoice::release_ms` e `plan` em `zones.rs`; conferido por `sampled-params.json`).
 */
export const SAMPLED_PAD_PARAMS: Record<InstrumentVoiceId, { attackMs: number; releaseMs: number }> = {
  piano: { attackMs: 1, releaseMs: 300 },
  nylon: { attackMs: 1, releaseMs: 280 },
  steel: { attackMs: 1, releaseMs: 300 },
  electric: { attackMs: 1, releaseMs: 300 },
  bass: { attackMs: 1, releaseMs: 250 },
  strings: { attackMs: 1, releaseMs: 400 },
  drums: { attackMs: 0.2, releaseMs: 40 },
};
const HAT_CHOKE = 250;
const SYNTH_DRUMS: readonly { gain: number; pan: number }[] = [
  { gain: 0.86, pan: 0 }, { gain: 0.72, pan: 0 }, { gain: 0.54, pan: 0.25 }, { gain: 0.54, pan: 0.25 },
  { gain: 0.76, pan: -0.26 }, { gain: 0.72, pan: 0.22 }, { gain: 0.72, pan: 0 }, { gain: 0.48, pan: -0.22 },
];
/** Peças da bateria na ordem dos pads (contrato §2). */
export const DRUM_PIECE_NAMES = ['kick', 'snare', 'closedHat', 'openHat', 'floorTom', 'rackTom', 'clap', 'crash'] as const;
/** Notas GM de cada peça, na ordem dos pads (contrato §2). */
export const DRUM_PIECE_NOTES: readonly (readonly number[])[] = [[36], [38], [42], [46], [41, 43], [45, 48, 50], [39, 37], [49, 57]];
/** Velocidade que escolhe a camada (uma por nota/peça), como no motor. */
export const PICK_VELOCITY = 100;
/** Alternativas de round-robin por pad (`MAX_PAD_SAMPLES` do motor). */
export const MAX_PAD_SAMPLES = 4;

export function isNeutralTweak(tweak: VoiceTweak): boolean {
  return tweak.volume === 1 && tweak.attackMs === null && tweak.releaseMs === null
    && (tweak.pieces ?? []).every(piece => piece.volume === 1 && piece.tuneSemitones === 0);
}

export function dbToGain(db: number) {
  return Math.pow(10, db / 20);
}

// ---------- plano de zonas (espelho de `zones.rs`) ----------

/** O que o plano lê de uma zona (serve para as zonas do Acervo e para as do motor). */
export type PlanZone = {
  lokey: number;
  hikey: number;
  rootKey: number;
  lovel: number;
  hivel: number;
  piece?: string | null;
  seqPosition?: number;
  seqLength?: number;
  randLo?: number;
  randHi?: number;
  loopMode?: string;
};

/** Um pad do plano: `slot` é o offset da nota (melódicos) ou o índice da peça (bateria). */
export type PlannedPad = { pad: number; slot: number; zones: number[] };
export type VoicePlan = { pads: PlannedPad[]; synthDrums: number[] };

const finiteOr = (value: number | undefined, fallback: number) => typeof value === 'number' && Number.isFinite(value) ? value : fallback;
const seqOf = (value: number | undefined) => Math.max(1, Math.trunc(finiteOr(value, 1)));
/** Peça como o motor vê: índice do pad, `-1` para peça sem pad (`ride`, `other`), null sem peça. */
const pieceIndex = (zone: PlanZone): number | null => {
  if (zone.piece === undefined || zone.piece === null) return null;
  return (DRUM_PIECE_NAMES as readonly string[]).indexOf(zone.piece);
};
const covers = (zone: PlanZone, note: number) => note >= zone.lokey && note <= zone.hikey;
const hasPick = (zone: PlanZone) => PICK_VELOCITY >= zone.lovel && PICK_VELOCITY <= zone.hivel;
/** > 0 quando `a` é camada melhor: contém a velocidade 100, depois maior `hivel`. */
const compareRank = (a: PlanZone, b: PlanZone) => Number(hasPick(a)) - Number(hasPick(b)) || a.hivel - b.hivel;

function bestLayer(zones: readonly PlanZone[], candidates: readonly number[]): number | null {
  let best: number | null = null;
  for (const i of candidates) if (best === null || compareRank(zones[i], zones[best]) > 0) best = i;
  return best;
}

function covering(zones: readonly PlanZone[], note: number, filter: (zone: PlanZone) => boolean = () => true): number | null {
  return bestLayer(zones, zones.flatMap((zone, i) => covers(zone, note) && filter(zone) ? [i] : []));
}

function nearestRoot(zones: readonly PlanZone[], note: number): number | null {
  let best: number | null = null;
  zones.forEach((zone, i) => {
    if (best === null) { best = i; return; }
    const d = Math.abs(zone.rootKey - note) - Math.abs(zones[best].rootKey - note);
    if (d < 0 || d === 0 && compareRank(zone, zones[best]) > 0) best = i;
  });
  return best;
}

const sameSlot = (a: PlanZone, b: PlanZone) =>
  a.lokey === b.lokey && a.hikey === b.hikey && a.lovel === b.lovel && a.hivel === b.hivel && pieceIndex(a) === pieceIndex(b);

/**
 * Round-robin de `chosen`: zonas do mesmo slot (tecla, velocidade e peça) que se alternam, só quando
 * há informação de rotação (`seqLength > 1` ou faixas `rand` diferentes), na ordem
 * `seqPosition`/`randLo`, no máximo `MAX_PAD_SAMPLES`.
 */
export function roundRobin(zones: readonly PlanZone[], chosen: number): number[] {
  const c = zones[chosen];
  const same = zones.flatMap((zone, i) => sameSlot(zone, c) ? [i] : []);
  const range = (zone: PlanZone) => [finiteOr(zone.randLo, 0), finiteOr(zone.randHi, 1)];
  const [lo, hi] = range(c);
  const rotates = same.some(i => seqOf(zones[i].seqLength) > 1) || same.some(i => { const [l, h] = range(zones[i]); return l !== lo || h !== hi; });
  if (!rotates) return [chosen];
  return same
    .sort((a, b) => seqOf(zones[a].seqPosition) - seqOf(zones[b].seqPosition) || range(zones[a])[0] - range(zones[b])[0] || a - b)
    .slice(0, MAX_PAD_SAMPLES);
}

/** Zonas (índices em `zones`) que o motor põe em cada pad da voz, exatamente como `plan()` em `zones.rs`. */
export function planVoiceZones(drums: boolean, zones: readonly PlanZone[]): VoicePlan {
  const plan: VoicePlan = { pads: [], synthDrums: [] };
  if (!drums) {
    for (let slot = 0; slot < NOTES_PER_VOICE; slot++) {
      const zone = covering(zones, FIRST_MELODIC_NOTE + slot) ?? nearestRoot(zones, FIRST_MELODIC_NOTE + slot);
      if (zone !== null) plan.pads.push({ pad: slot, slot, zones: roundRobin(zones, zone) });
    }
    return plan;
  }
  DRUM_PIECE_NOTES.forEach((notes, piece) => {
    let zone = bestLayer(zones, zones.flatMap((z, i) => pieceIndex(z) === piece ? [i] : []));
    for (const note of notes) {
      if (zone !== null) break;
      zone = covering(zones, note, z => pieceIndex(z) === null);
    }
    if (zone === null) plan.synthDrums.push(piece);
    else plan.pads.push({ pad: DRUM_START_PAD + piece, slot: piece, zones: roundRobin(zones, zone) });
  });
  return plan;
}

/** Zona principal que o motor usa para `note` num instrumento melódico (velocidade 100). */
export function zoneForNote<Z extends PlanZone>(zones: readonly Z[], note: number): Z | null {
  const index = covering(zones, note) ?? nearestRoot(zones, note);
  return index === null ? null : zones[index];
}

function synthMelodicPitch(note: number) {
  const anchor = ANCHORS[Math.min(ANCHORS.length - 1, Math.floor((note - FIRST_MELODIC_NOTE) / NOTES_PER_ANCHOR))];
  return note - anchor;
}

/**
 * Parâmetros de cada pad da voz, com o ajuste aplicado. `zones` null = timbre sintetizado.
 * Com zonas do Acervo, ganho e pitch são só os do usuário (o motor já pôs a afinação e o `gainDb`
 * de cada zona na amostra) e modo/ataque/liberação de base seguem o plano do motor.
 */
export function voicePadParams(voice: InstrumentVoiceId, zones: readonly InstrumentZone[] | null, tweak: VoiceTweak): { pad: number; params: PadParamsValue }[] {
  const clampMs = (value: number | null, fallback: number) => value === null || !Number.isFinite(value) ? fallback : Math.max(0, Math.min(4000, value));
  const volume = Number.isFinite(tweak.volume) ? Math.max(0, Math.min(2, tweak.volume)) : 1;
  const sampled = zones && zones.length ? zones : null;
  const plan = sampled ? planVoiceZones(voice === 'drums', sampled) : null;
  const plannedSlot = new Map(plan?.pads.map(p => [p.slot, p.zones]) ?? []);
  const base = SAMPLED_PAD_PARAMS[voice];
  if (voice === 'drums') {
    return SYNTH_DRUMS.map((synth, piece) => {
      const pieceTweak = tweak.pieces?.[piece] ?? NEUTRAL_PIECE;
      const isSampled = plannedSlot.has(piece);
      const pieceVolume = Number.isFinite(pieceTweak.volume) ? Math.max(0, Math.min(2, pieceTweak.volume)) : 1;
      const tune = Number.isFinite(pieceTweak.tuneSemitones) ? Math.max(-12, Math.min(12, pieceTweak.tuneSemitones)) : 0;
      return {
        pad: DRUM_START_PAD + piece,
        params: {
          gain: (isSampled ? 1 : synth.gain) * volume * pieceVolume,
          pitchSemitones: tune,
          pan: synth.pan,
          chokeGroup: piece === 2 || piece === 3 ? HAT_CHOKE : 0,
          mode: 'oneShot',
          attackMs: clampMs(tweak.attackMs, isSampled ? base.attackMs : 0.6),
          releaseMs: clampMs(tweak.releaseMs, base.releaseMs),
        },
      };
    });
  }
  const index = MELODIC_VOICE_ORDER.indexOf(voice);
  const synth = SYNTH_VOICE[voice];
  return Array.from({ length: NOTES_PER_VOICE }, (_, offset) => {
    const note = FIRST_MELODIC_NOTE + offset;
    const alts = sampled ? plannedSlot.get(offset) : undefined;
    const oneShot = sampled && alts ? alts.every(i => sampled[i].loopMode === 'one_shot') : false;
    return {
      pad: MELODIC_START_PAD + index * NOTES_PER_VOICE + offset,
      params: {
        gain: (alts ? 1 : synth.gain) * volume,
        pitchSemitones: alts ? 0 : synthMelodicPitch(note),
        pan: 0,
        chokeGroup: 0,
        mode: oneShot ? 'oneShot' : 'gate',
        attackMs: clampMs(tweak.attackMs, alts ? base.attackMs : 1.2),
        releaseMs: clampMs(tweak.releaseMs, alts ? base.releaseMs : synth.releaseMs),
      },
    };
  });
}
