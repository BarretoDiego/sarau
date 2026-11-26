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
