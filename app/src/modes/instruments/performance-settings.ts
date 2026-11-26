import { DEFAULT_DRUM_PLACEMENTS, type DrumPlacement } from './drum-pattern.ts';
import { rhythmInterval } from './melodic-theory.ts';

export type Dynamics = 'responsive' | 'soft' | 'strong';
export type BeatDivision = 'quarter' | 'eighth' | 'sixteenth';
export type StrumDirection = 'down' | 'up';
export type StrumSpread = 'tight' | 'natural' | 'open';

const DIVISIONS: Record<BeatDivision, number> = { quarter: 1, eighth: 2, sixteenth: 4 };
const STRUM_SPREAD: Record<StrumSpread, number> = { tight: 11, natural: 24, open: 46 };

export function dynamicVelocity(dynamics: Dynamics, natural: number) {
  return dynamics === 'soft' ? natural * 0.64 : dynamics === 'strong' ? Math.min(1, natural * 1.35) : natural;
}

export function beatSubdivision(bpm: number, division: BeatDivision) {
  return rhythmInterval(bpm, DIVISIONS[division]);
}

export function stringPhrasePlan(notes: readonly number[], articulations: {
  style: 'strum' | 'picking';
  bpm: number;
  division: BeatDivision;
  dynamics: Dynamics;
  direction: StrumDirection;
  spread: StrumSpread;
}) {
  const { style, bpm, division, dynamics, direction, spread } = articulations;
  const picking = style === 'picking';
  const interval = picking ? beatSubdivision(bpm, division) : STRUM_SPREAD[spread];
  const lanes = picking
    ? [0, notes.length - 2, 1, notes.length - 1]
    : notes.map((_, index) => direction === 'down' ? index : notes.length - 1 - index);
  return lanes.map((lane, index) => ({
    lane,
    note: notes[lane],
    velocity: dynamicVelocity(dynamics, index === 0 ? 0.83 : 0.68),
    offsetMs: index * interval,
    durationMs: picking ? interval * 1.38 : 410 - index * interval,
  }));
}

export const DRUM_GROOVES = [
  { id: 'essential', label: 'Essencial', placements: DEFAULT_DRUM_PLACEMENTS },
  { id: 'sparse', label: 'Espaçado', placements: [
    { complexity: 0, intensity: 2 },
    { complexity: 1, intensity: 1 },
    null, null, null, null,
    { complexity: 0, intensity: 0 },
    null,
  ] },
  { id: 'full', label: 'Cheio', placements: [
    { complexity: 2, intensity: 3 },
    { complexity: 1, intensity: 2 },
    { complexity: 2, intensity: 1 },
    { complexity: 0, intensity: 2 },
    null,
    { complexity: 1, intensity: 1 },
    null, null,
  ] },
] satisfies readonly { id: string; label: string; placements: readonly (DrumPlacement | null)[] }[];

export function grooveMatches(placements: readonly (DrumPlacement | null)[], preset: readonly (DrumPlacement | null)[]) {
  return placements.length === preset.length && placements.every(
    (placement, index) => placement?.complexity === preset[index]?.complexity && placement?.intensity === preset[index]?.intensity,
  );
}

/** Padrões automáticos das Cordas (tocam a cada compasso no acorde escolhido). */
export type AutoplayPattern = 'off' | 'pop' | 'ballad' | 'picking';
export const AUTOPLAY_PATTERNS = [
  { id: 'off', label: 'Desligado' }, { id: 'pop', label: 'Batida pop' },
  { id: 'ballad', label: 'Balada' }, { id: 'picking', label: 'Dedilhado' },
] as const satisfies readonly { id: AutoplayPattern; label: string }[];

type Stroke = { beat: number; kind: 'down' | 'up'; accent: number } | { beat: number; kind: 'pick'; lane: number; accent: number };
const STROKES: Record<Exclude<AutoplayPattern, 'off'>, readonly Stroke[]> = {
  // D . D U . U D U (colcheias)
  pop: [
    { beat: 0, kind: 'down', accent: 1 }, { beat: 1, kind: 'down', accent: 0.8 }, { beat: 1.5, kind: 'up', accent: 0.62 },
    { beat: 2.5, kind: 'up', accent: 0.66 }, { beat: 3, kind: 'down', accent: 0.86 }, { beat: 3.5, kind: 'up', accent: 0.6 },
  ],
  ballad: [
    { beat: 0, kind: 'down', accent: 1 }, { beat: 2, kind: 'down', accent: 0.85 }, { beat: 2.5, kind: 'up', accent: 0.58 }, { beat: 3.5, kind: 'up', accent: 0.6 },
  ],
  // Baixo, e as cordas de cima alternando, em colcheias (lane −1 = baixo, outros contam de cima).
  picking: [0, 2, 3, 1, 2, 3, 1, 2].map((lane, step) => ({ beat: step / 2, kind: 'pick' as const, lane: step === 0 ? -1 : lane, accent: step === 0 ? 1 : 0.7 })),
};

/** Notas de um compasso 4/4 do padrão sobre as cordas do acorde (graves → agudos). */
export function autoplayBar(notes: readonly number[], pattern: Exclude<AutoplayPattern, 'off'>, bpm: number, dynamics: Dynamics, spread: StrumSpread) {
  const beatMs = 60_000 / (Number.isFinite(bpm) && bpm > 0 ? bpm : 120);
  const out: { note: number; velocity: number; offsetMs: number; durationMs: number; lane: number }[] = [];
  if (!notes.length) return out;
  for (const stroke of STROKES[pattern]) {
    const at = stroke.beat * beatMs;
    if (stroke.kind === 'pick') {
      const lane = stroke.lane < 0 ? 0 : Math.max(1, notes.length - 1 - stroke.lane);
      out.push({ note: notes[lane], lane, velocity: dynamicVelocity(dynamics, 0.78 * stroke.accent), offsetMs: at, durationMs: beatMs * 1.4 });
      continue;
    }
    const order = notes.map((_, index) => stroke.kind === 'down' ? index : notes.length - 1 - index);
    // Puxadas para cima tocam só as cordas agudas, como na mão de verdade.
    const lanes = stroke.kind === 'up' ? order.slice(0, Math.max(3, Math.ceil(notes.length / 2))) : order;
    lanes.forEach((lane, index) => out.push({
      note: notes[lane], lane, velocity: dynamicVelocity(dynamics, (index === 0 ? 0.84 : 0.7) * stroke.accent),
      offsetMs: at + index * STRUM_SPREAD[spread] * 0.6, durationMs: beatMs * 0.95,
    }));
  }
  return out.sort((a, b) => a.offsetMs - b.offsetMs);
}

export function barMs(bpm: number) {
  return 4 * 60_000 / (Number.isFinite(bpm) && bpm > 0 ? bpm : 120);
}
