import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeInstrumentMidi } from './instrument-midi.ts';

test('exports a single-track MIDI file with tempo, instrument programs and General MIDI percussion', () => {
  const midi = encodeInstrumentMidi([
    { voice: 'nylon', note: 60, velocity: 0.5, offsetMs: 0, durationMs: 250 },
    { voice: 'drums', note: 1, velocity: 1, offsetMs: 250, durationMs: 250 },
  ], 60);

  assert.deepEqual([...midi], [
    0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0x01, 0xe0,
    0x4d, 0x54, 0x72, 0x6b, 0, 0, 0, 30,
    0, 0xff, 0x51, 3, 0x0f, 0x42, 0x40,
    0, 0xc1, 24,
    0, 0x91, 60, 64,
    120, 0x81, 60, 0,
    0, 0x99, 38, 127,
    120, 0x89, 38, 0,
    0, 0xff, 0x2f, 0,
  ]);
});

test('releases before reattacking the same pitch and writes multibyte deltas', () => {
  const midi = encodeInstrumentMidi([
    { voice: 'piano', note: 60, velocity: 0.5, offsetMs: 0, durationMs: 750 },
    { voice: 'piano', note: 60, velocity: 0.25, offsetMs: 500, durationMs: 125 },
    { voice: 'piano', note: 60, velocity: 1, offsetMs: 500, durationMs: 250 },
  ]);

  assert.deepEqual([...midi.subarray(32)], [
    0, 0x90, 60, 64,
    0x83, 0x60, 0x80, 60, 0,
    0, 0x90, 60, 127,
    0x81, 0x70, 0x80, 60, 0,
    0, 0xff, 0x2f, 0,
  ]);
});
