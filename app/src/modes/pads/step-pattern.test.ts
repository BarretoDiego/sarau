import assert from 'node:assert/strict';
import { test } from 'node:test';
import { demoQuery } from '../../code/pattern-service.ts';
import { stepAtCycle, stepPattern } from './step-pattern.ts';

test('the pattern plays all loaded rows in their own bank on the exact sixteenth', () => {
  const row = (...steps: number[]) => Array.from({ length: 16 }, (_, index) => steps.includes(index));
  const pattern = stepPattern(3, { 0: row(0, 15), 5: row(3), 12: row(3), 14: row(3) }, pad => pad !== 14);
  assert.ok(pattern);
  assert.deepEqual(demoQuery(pattern, 0, 1).haps.map(({ begin, end, value }) => [begin, end, value.out, value.outId, value.value]), [
    [0, 1 / 16, 'pads', 3, 0],
    [3 / 16, 4 / 16, 'pads', 3, 5],
    [3 / 16, 4 / 16, 'pads', 3, 12],
    [15 / 16, 1, 'pads', 3, 0],
  ]);
});

test('patterns containing no active step for a loaded pad cannot start', () => {
  assert.equal(stepPattern(0, { 0: [false], 1: [true] }, pad => pad === 0), null);
});

test('the playhead wraps at the end of each sixteen-step bar', () => {
  assert.equal(stepAtCycle(null), null);
  assert.equal(stepAtCycle(2 + 3 / 16), 3);
  assert.equal(stepAtCycle(2.999), 15);
  assert.equal(stepAtCycle(3), 0);
});
