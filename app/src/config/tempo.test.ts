import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_TEMPO, formatTempo, normalizeTempo } from './tempo.ts';

test('the shared tempo always shows its unit, with a pt-BR decimal only when it has a fraction', () => {
  assert.equal(formatTempo(92), '92 BPM');
  assert.equal(formatTempo(93.5), '93,5 BPM');
  assert.equal(formatTempo(120.04), '120 BPM');
});

test('a stored tempo is clamped, rounded to 0.1 BPM and falls back to 92 when invalid', () => {
  assert.equal(normalizeTempo(undefined), DEFAULT_TEMPO);
  assert.equal(normalizeTempo('120'), DEFAULT_TEMPO);
  assert.equal(normalizeTempo(Number.NaN), DEFAULT_TEMPO);
  assert.equal(normalizeTempo(12), 30);
  assert.equal(normalizeTempo(999), 300);
  assert.equal(normalizeTempo(93.46), 93.5);
  assert.equal(normalizeTempo(Number.NaN, 110), 110);
});
