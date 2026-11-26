import assert from 'node:assert/strict';
import test from 'node:test';
import { adjustFaderValue, faderValueAt, shouldPulseFader } from './fader-interaction.ts';

test('continuous faders preserve the full touch precision and clamp only the ends', () => {
  const range = { min: -1, max: 1 };
  assert.equal(faderValueAt(0.012345678, range), 0.012345678);
  assert.equal(faderValueAt(2, range), 1);
  assert.equal(faderValueAt(-2, range), -1);
  assert.equal(faderValueAt(0.012345678, { ...range, snapStep: 0 }), 0.012345678);
  assert.equal(faderValueAt(0.012345678, { ...range, snapStep: Infinity }), 0.012345678);
});

test('snapped bipolar values are anchored at zero and keep partial steps at the ends', () => {
  const range = { min: -0.025, max: 0.038, snapStep: 0.01 };
  assert.equal(faderValueAt(-0.001, range), 0);
  assert.equal(faderValueAt(0.006, range), 0.01);
  assert.equal(faderValueAt(-0.016, range), -0.02);
  assert.equal(faderValueAt(-0.024, range), range.min);
  assert.equal(faderValueAt(0.035, range), range.max);
});

test('one-sided sliders snap relative to their starting value', () => {
  const range = { min: 2, max: 13, snapStep: 5 };
  assert.equal(faderValueAt(8, range), 7);
  assert.equal(faderValueAt(12, range), 12);
  assert.equal(faderValueAt(12.8, range), 13);
});

test('accessibility adjusts to the next grid point from off-grid values and endpoints', () => {
  const range = { min: -0.025, max: 0.038, snapStep: 0.01 };
  assert.equal(adjustFaderValue(0.004, -1, range), 0);
  assert.equal(adjustFaderValue(0.004, 1, range), 0.01);
  assert.equal(adjustFaderValue(-0.025, 1, range), -0.02);
  assert.equal(adjustFaderValue(-0.02, -1, range), range.min);
  assert.equal(adjustFaderValue(0.03, 1, range), range.max);
  assert.equal(adjustFaderValue(range.max, -1, range), 0.03);
  assert.equal(adjustFaderValue(range.max, 1, range), range.max);
  assert.equal(adjustFaderValue(0.3, -1, { min: 0, max: 1, snapStep: 0.1 }), 0.2);
  assert.equal(adjustFaderValue(0, 1, { min: -1, max: 1 }), 0.1);
});

test('continuous haptics mark end stops and center crossings without pulsing inside the center band', () => {
  const range = { min: -1, max: 1 };
  assert.equal(shouldPulseFader(-0.5, -0.6, range, 100, true), false);
  assert.equal(shouldPulseFader(-0.1, 0.1, range, 100, true), true);
  assert.equal(shouldPulseFader(-0.1, -0.01, range, 100, true), true);
  assert.equal(shouldPulseFader(-0.01, 0.01, range, 100, true), false);
  assert.equal(shouldPulseFader(0.01, 0.1, range, 100, true), false);
  assert.equal(shouldPulseFader(-0.1, 0.1, range, 100, false), false);
  assert.equal(shouldPulseFader(0.9, 1, range, 100, false), true);
  assert.equal(shouldPulseFader(1, 1, range, 100, false), false);
});

test('snapped haptics pulse on distinct steps and rate-limit fast movement', () => {
  const range = { min: 0, max: 1, snapStep: 0.1 };
  assert.equal(shouldPulseFader(0.4, 0.5, range, 100, false), true);
  assert.equal(shouldPulseFader(0.5, 0.5, range, 100, false), false);
  assert.equal(shouldPulseFader(0.5, 0.6, range, 10, false), false);
  assert.equal(shouldPulseFader(0.6, 0.8, range, 45, false), true);
});
