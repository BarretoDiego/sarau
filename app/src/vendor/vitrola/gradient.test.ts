import assert from 'node:assert/strict';
import test from 'node:test';
import { diagonalEnd } from './gradient.ts';

/** Gradient position t of pixel p along start→end (Android's pixel-space interpolation). */
function t(width: number, height: number, end: { x: number; y: number }, p: { x: number; y: number }) {
  const s = { x: width, y: 0 };
  const e = { x: end.x * width, y: end.y * height };
  const d = { x: e.x - s.x, y: e.y - s.y };
  return ((p.x - s.x) * d.x + (p.y - s.y) * d.y) / (d.x * d.x + d.y * d.y);
}

test('Home glow (#31): on Android the whole bottom edge is past the fade-out stop (no seam)', () => {
  for (const [w, h] of [[411, 260], [914, 260], [1280, 260], [360, 260], [200, 400]]) {
    const end = diagonalEnd(w, h, true);
    for (let x = 0; x <= w; x += w / 20) assert.ok(t(w, h, end, { x, y: h }) >= 0.5 - 1e-9, `${w}x${h} at x=${x}`);
    // the opposite corner keeps the full gradient length, like iOS
    assert.ok(Math.abs(t(w, h, end, { x: 0, y: h }) - 1) < 1e-9);
  }
  assert.ok(t(411, 260, { x: 0, y: 1 }, { x: 411, y: 260 }) < 0.5, 'the old end point left color at the bottom-right corner');
  assert.deepEqual(diagonalEnd(411, 260, false), { x: 0, y: 1 });
});
