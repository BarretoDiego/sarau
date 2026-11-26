import assert from 'node:assert/strict';
import test from 'node:test';
import { demoQuery } from '../../code/pattern-service.ts';
import { DRUM_GRID_SIZE, DRUM_PIECES, drumPattern, gridPlacement } from './drum-pattern.ts';

test('keeps each drum voice on the internal kit bank and applies its intensity', () => {
  const settings = DRUM_PIECES.map((_, piece) => piece === 0 ? { complexity: 1, intensity: 1 } : null);
  const pattern = drumPattern(settings);
  assert.ok(pattern);
  assert.deepEqual(demoQuery(pattern, 0, 1).haps.map(event => [
    event.begin, event.value.value, event.value.gain, event.value.out, event.value.outId,
  ]), [[0, 0, 0.52, 'pads', 8], [0.5, 0, 0.52, 'pads', 8]]);
});

test('each complexity adds playable hits without removing the simpler groove', () => {
  DRUM_PIECES.forEach((piece, index) => {
    let previous: number[] = [];
    for (let complexity = 0; complexity < DRUM_GRID_SIZE; complexity++) {
      const pattern = drumPattern(DRUM_PIECES.map((_, note) => note === index ? { complexity, intensity: 3 } : null));
      assert.ok(pattern);
      const positions = demoQuery(pattern, 0, 1).haps.map(event => event.begin);
      assert.ok(positions.length > previous.length, piece.name);
      assert.ok(previous.every(position => positions.includes(position)), piece.name);
      previous = positions;
    }
  });
});

test('leaves unplaced instruments silent', () => {
  assert.equal(drumPattern(DRUM_PIECES.map(() => null)), null);
});

test('maps drags toward strong and dense, with the drop held inside the grid', () => {
  assert.deepEqual(gridPlacement(0, 240, 360, 240), { complexity: 0, intensity: 0 });
  assert.deepEqual(gridPlacement(420, -20, 360, 240), { complexity: 3, intensity: 3 });
  assert.deepEqual(gridPlacement(89, 119, 360, 240), { complexity: 0, intensity: 2 });
  assert.equal(gridPlacement(89, 119, 0, 240), null);
});
