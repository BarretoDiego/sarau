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
