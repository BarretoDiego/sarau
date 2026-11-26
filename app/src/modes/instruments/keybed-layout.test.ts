import assert from 'node:assert/strict';
import test from 'node:test';
import { keybedGeometry, keybedRange } from './keybed-layout.ts';
import { notesInOctave } from './melodic-theory.ts';

test('a 320 dp phone keeps all twelve pitches across two tap-only ranges with 44 dp keys', () => {
  const available = 270;
  for (const octave of [2, 3, 4, 5]) {
    const pitches = notesInOctave(octave, 0, 'chromatic');
    const lower = keybedGeometry(pitches, available, keybedRange(available, 'lower'));
    const upper = keybedGeometry(pitches, available, keybedRange(available, 'upper'));
    assert.equal(lower.length, 5);
    assert.equal(upper.length, 7);
    const keys = [...lower, ...upper];
    assert.deepEqual(keys.map(key => key.pitch).sort((a, b) => a - b), pitches);
    assert.ok(keys.every(key => key.width >= 44 && key.left >= 0 && key.left + key.width <= available));
  }
});

test('a full octave appears at 308 dp and keeps accidentals at least 44 dp wide', () => {
  const available = 308;
  const pitches = notesInOctave(4, 0, 'chromatic');
  const range = keybedRange(available, 'upper');
  assert.equal(range, 'all');
  const keys = keybedGeometry(pitches, available, range);
  assert.equal(keys.length, 12);
  assert.equal(keys.filter(key => key.black).length, 5);
  assert.ok(keys.every(key => key.width >= 44));
  assert.deepEqual(keys.map(key => key.black), [false, false, false, false, false, false, false, true, true, true, true, true]);
});
