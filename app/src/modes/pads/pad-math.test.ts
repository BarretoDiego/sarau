import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contrastRatio } from '../../vendor/vitrola/artwork-palette.ts';
import { bankColors, padAtPoint, padGridPosition, tapTempo, velocityFromTouch } from './pad-math.ts';

test('simultaneous pointers map to their own pad and velocity coordinates', () => {
  assert.deepEqual(padAtPoint(20, 187, 220, 8), { pad: 0, y: 16 });
  assert.deepEqual(padAtPoint(180, 28, 220, 8), { pad: 15, y: 28 });
  assert.equal(padAtPoint(51, 63, 220, 8), null);
  assert.equal(padAtPoint(220, 45, 220, 8), null);
});

test('velocity: bottom of the pad is loud, top is soft, edges saturate', () => {
  assert.equal(velocityFromTouch(80, 80), 127);
  assert.equal(velocityFromTouch(78, 80), 127);
  assert.equal(velocityFromTouch(0, 80), 1);
  assert.equal(velocityFromTouch(3, 80), 1);
  const mid = velocityFromTouch(40, 80);
  assert.ok(mid > 55 && mid < 72, `mid ${mid}`);
});

test('velocity is monotonic and the curve bends it', () => {
  let last = 0;
  for (let y = 0; y <= 100; y += 5) {
    const v = velocityFromTouch(y, 100);
    assert.ok(v >= last);
    last = v;
  }
  assert.ok(velocityFromTouch(50, 100, 'position', 0.5) > velocityFromTouch(50, 100, 'position', 1));
  assert.ok(velocityFromTouch(50, 100, 'position', 2) < velocityFromTouch(50, 100, 'position', 1));
});

test('velocity: fixed mode and degenerate sizes', () => {
  assert.equal(velocityFromTouch(1, 100, 'fixed'), 127);
  assert.equal(velocityFromTouch(10, 0), 100);
  assert.equal(velocityFromTouch(Number.NaN, 80), 100);
});

test('pad 1 sits bottom-left, pad 16 top-right (MPC layout)', () => {
  assert.deepEqual(padGridPosition(0), { row: 3, col: 0 });
  assert.deepEqual(padGridPosition(15), { row: 0, col: 3 });
  assert.deepEqual(padGridPosition(5), { row: 2, col: 1 });
});

test('bank colors keep AA label contrast lit and unlit', () => {
  for (const scheme of ['dark', 'light'] as const) {
    for (let bank = 0; bank < 8; bank++) {
      const c = bankColors(bank, scheme);
      assert.ok(contrastRatio(c.ink, c.fill) >= 4.5, `bank ${bank} ${scheme} fill`);
      assert.ok(contrastRatio(c.litInk, c.lit) >= 4.5, `bank ${bank} ${scheme} lit`);
    }
  }
});

test('tap tempo averages recent intervals and resets after long gaps', () => {
  assert.equal(tapTempo([0, 500, 1000, 1500]), 120);
  assert.equal(tapTempo([0]), null);
  assert.equal(tapTempo([0, 5000]), null);
  assert.equal(tapTempo([0, 3000, 3600, 4200]), 100);
});
