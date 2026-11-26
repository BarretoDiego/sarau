import type { Pattern } from '../../code/ast';

export const DRUM_BANK = 8;
export const DRUM_PATTERN_SLOT = 2;
export const DRUM_STEP_COUNT = 16;
export const DRUM_GRID_SIZE = 4;

export type DrumPlacement = { complexity: number; intensity: number };

export const DRUM_PIECES = [
  { name: 'Bumbo', mark: 'B', steps: [0, 8, 10, 6, 14, 3, 11, 15] },
  { name: 'Caixa', mark: 'C', steps: [4, 12, 15, 11, 7, 3, 14, 10] },
  { name: 'Chimbal fechado', mark: 'CF', steps: [0, 4, 8, 12, 2, 6, 10, 14, 1, 3, 5, 7, 9, 11, 13, 15] },
  { name: 'Chimbal aberto', mark: 'CA', steps: [14, 6, 10, 2, 7, 11, 15, 3] },
  { name: 'Tom grave', mark: 'TG', steps: [12, 14, 9, 13, 2, 3, 8, 15] },
  { name: 'Tom agudo', mark: 'TA', steps: [13, 15, 10, 14, 1, 5, 7, 11] },
  { name: 'Palma', mark: 'Pa', steps: [4, 12, 11, 15, 1, 3, 7, 9] },
  { name: 'Prato', mark: 'Pr', steps: [0, 8, 12, 4, 2, 6, 10, 14] },
] as const;

export const COMPLEXITY_LABELS = ['Simples', 'Regular', 'Variado', 'Denso'] as const;
export const INTENSITY_LABELS = ['Suave', 'Média', 'Alta', 'Forte'] as const;
export const DRUM_INTENSITIES = [0.3, 0.52, 0.75, 0.94] as const;

export const DEFAULT_DRUM_PLACEMENTS: readonly (DrumPlacement | null)[] = [
  { complexity: 1, intensity: 3 },
  { complexity: 1, intensity: 2 },
  { complexity: 1, intensity: 1 },
  null, null, null, null, null,
];

export function pieceSteps(piece: number, complexity: number): readonly number[] {
  const steps = DRUM_PIECES[piece].steps;
  const density = piece === 2 ? [2, 4, 8, 16] : [1, 2, 4, 8];
  return steps.slice(0, density[complexity]);
}

export function drumPattern(placements: readonly (DrumPlacement | null)[]): Pattern | null {
  const lines: Pattern[] = [];
  DRUM_PIECES.forEach((_, piece) => {
    const placement = placements[piece];
    if (!placement) return;
    const steps = pieceSteps(piece, placement.complexity);
    lines.push({
      type: 'control',
      name: 'gain',
      value: DRUM_INTENSITIES[placement.intensity],
      child: {
        type: 'seq',
        children: Array.from({ length: DRUM_STEP_COUNT }, (_, step) => steps.includes(step)
          ? { type: 'atom', value: piece } : { type: 'silence' }),
      },
    });
  });
  return lines.length > 0 ? { type: 'output', target: { kind: 'pads', bank: DRUM_BANK }, child: { type: 'stack', children: lines } } : null;
}

export function gridPlacement(x: number, y: number, width: number, height: number): DrumPlacement | null {
  if (width <= 0 || height <= 0) return null;
  const clamp = (value: number) => Math.max(0, Math.min(DRUM_GRID_SIZE - 1, value));
  return {
    complexity: clamp(Math.floor(x / width * DRUM_GRID_SIZE)),
    intensity: DRUM_GRID_SIZE - 1 - clamp(Math.floor(y / height * DRUM_GRID_SIZE)),
  };
}
