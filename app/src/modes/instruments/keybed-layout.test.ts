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

test('the keys toolbar rows depend on width and font only, never on the scale name (#30, #16)', async () => {
  const { keysToolbarMetrics, keysToolbarRows } = await import('./keybed-layout.ts');
  assert.equal(keysToolbarRows(388, 1), 'double', '412 dp phone');
  assert.equal(keysToolbarRows(388, 1.35), 'triple', '412 dp phone with large font');
  assert.equal(keysToolbarRows(296, 1), 'triple', '320 dp phone');
  assert.equal(keysToolbarRows(780, 1), 'single', 'landscape');
  // Each row of the chosen layout fits; "Pentatônica" is the reserved scale width.
  for (const [width, font] of [[388, 1], [388, 1.35], [336, 1.35], [296, 1]] as const) {
    const m = keysToolbarMetrics(font);
    const rows = keysToolbarRows(width, font);
    if (rows === 'double') assert.ok(m.rowA <= width && m.rowB <= width);
    if (rows === 'triple') {
      assert.ok(m.tone + m.scale + 6 <= width, `${width}@${font} tone+scale`);
      assert.ok(m.octave + m.sustain + 44 + 44 + 18 <= width, `${width}@${font} second row`);
      assert.ok(m.actions <= width);
    }
    assert.ok(m.scale >= 20 + 'Pentatônica'.length * 7.2 * font);
  }
});

test('portrait free space becomes a second octave when two keyboards fit (#30)', async () => {
  const { KEYBED_CHROME, portraitKeybeds } = await import('./keybed-layout.ts');
  const tall = portraitKeybeds(578);
  assert.equal(tall.rows, 2);
  assert.ok(tall.keyHeight >= 180 && 2 * (tall.keyHeight + KEYBED_CHROME) + 8 <= 578);
  const short = portraitKeybeds(320);
  assert.deepEqual(short, { rows: 1, keyHeight: 320 - KEYBED_CHROME });
  assert.deepEqual(portraitKeybeds(100), { rows: 1, keyHeight: 180 });
  assert.equal(portraitKeybeds(2000).keyHeight, 322);
});
