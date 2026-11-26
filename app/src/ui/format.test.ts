import assert from 'node:assert/strict';
import test from 'node:test';
import { formatBpm, formatDb, formatDecimal, formatDuration, formatKey, formatSignedPercent } from './format.ts';

test('decimals use a comma and a real minus sign', () => {
  assert.equal(formatDecimal(174), '174,0');
  assert.equal(formatDecimal(-3.5), '−3,5');
  assert.equal(formatDecimal(-0.01), '0,0');
  assert.equal(formatDecimal(0.8, 2), '0,80');
});

test('bpm, dB and percent read like a mixer', () => {
  assert.equal(formatBpm(92), '92,0 BPM');
  assert.equal(formatDb(0), '0,0 dB');
  assert.equal(formatDb(2.5), '+2,5 dB');
  assert.equal(formatDb(-6), '−6,0 dB');
  assert.equal(formatSignedPercent(24.1), '+24,1 %');
  assert.equal(formatSignedPercent(0), '0,0 %');
});

test('one duration format for every length', () => {
  assert.equal(formatDuration(9.2), '0:09');
  assert.equal(formatDuration(222), '3:42');
  assert.equal(formatDuration(3725), '1:02:05');
});

test('keys show name and camelot together', () => {
  assert.equal(formatKey('Lá menor', '8A'), 'Lá menor · 8A');
  assert.equal(formatKey(undefined, '8A'), '8A');
});
