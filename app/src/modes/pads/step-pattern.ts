import type { Pattern } from '../../code/ast';

export const STEP_COUNT = 16;

/** One 4/4 cycle. Numeric events address pad slots directly, independent of the sound map. */
export function stepPattern(bank: number, rows: Readonly<Record<number, readonly boolean[]>>, hasSample: (pad: number) => boolean): Pattern | null {
  const children: Pattern[] = [];
  for (let pad = 0; pad < 16; pad++) {
    const row = rows[pad];
    if (!row?.some(Boolean) || !hasSample(pad)) continue;
    children.push({
      type: 'seq',
      children: Array.from({ length: STEP_COUNT }, (_, step) =>
        row[step] ? { type: 'atom', value: pad } : { type: 'silence' }),
    });
  }
  return children.length > 0
    ? { type: 'output', target: { kind: 'pads', bank }, child: { type: 'stack', children } }
    : null;
}

export function stepAtCycle(cycle: number | null): number | null {
  if (cycle === null || !Number.isFinite(cycle) || cycle < 0) return null;
  return Math.floor((cycle % 1) * STEP_COUNT);
}

export type PadRowSummary = { pad: number; steps: number[]; loaded: boolean };

/** Visão do padrão inteiro: os 16 pads do banco com os passos marcados de cada um. */
export function patternSummary(rows: Readonly<Record<number, readonly boolean[]>>, hasSample: (pad: number) => boolean): PadRowSummary[] {
  return Array.from({ length: 16 }, (_, pad) => ({
    pad,
    loaded: hasSample(pad),
    steps: (rows[pad] ?? []).flatMap((on, step) => on && step < STEP_COUNT ? [step] : []),
  }));
}

/** "passos 1, 5 e 9" · "passo 3" · "sem passos" (para leitores de tela). */
export function describeSteps(steps: readonly number[]): string {
  if (steps.length === 0) return 'sem passos';
  const numbers = steps.map(step => String(step + 1));
  if (numbers.length === 1) return `passo ${numbers[0]}`;
  return `passos ${numbers.slice(0, -1).join(', ')} e ${numbers.at(-1)}`;
}
