import assert from 'node:assert/strict';
import { test } from 'node:test';
import { crossfaderGains, planSync, syncRatio } from './mixer-math.ts';

const close = (a: number, b: number) => Math.abs(a - b) < 1e-9;

test('crossfader gains: ends isolate each side for every curve', () => {
  for (const curve of ['smooth', 'linear', 'scratch'] as const) {
    assert.ok(close(crossfaderGains(-1, curve).b, 0), `${curve} B silent at -1`);
    assert.ok(close(crossfaderGains(-1, curve).a, 1));
    assert.ok(close(crossfaderGains(1, curve).a, 0), `${curve} A silent at +1`);
    assert.ok(close(crossfaderGains(1, curve).b, 1));
  }
});

test('smooth is constant power, linear is constant amplitude, scratch is full in the middle', () => {
  for (const x of [-0.8, -0.3, 0, 0.4, 0.9]) {
    const s = crossfaderGains(x, 'smooth');
    assert.ok(close(s.a ** 2 + s.b ** 2, 1));
    const l = crossfaderGains(x, 'linear');
    assert.ok(close(l.a + l.b, 1));
  }
  assert.deepEqual(crossfaderGains(0, 'scratch'), { a: 1, b: 1 });
  assert.ok(close(crossfaderGains(0, 'smooth').a, Math.SQRT1_2));
});

test('syncRatio prefers the nearest of x1, x2, x0.5', () => {
  assert.ok(close(syncRatio(120, 126), 1.05));
  assert.ok(close(syncRatio(70, 140), 1));
  assert.ok(close(syncRatio(140, 72), 144 / 140));
  assert.equal(syncRatio(0, 120), 1);
});

test('planSync folds octaves and refuses ratios outside the pitch range (council #2)', () => {
  // 108 BPM master, follower detected at 174 (double time): +24,1 % even after folding.
  const refused = planSync(174, 108, 0.08);
  assert.equal(refused.ok, false);
  assert.ok(!refused.ok && refused.reason === 'out-of-range' && close(refused.needed, 216 / 174));
  assert.equal(planSync(174, 108, 0.16).ok, false);
  const wide = planSync(174, 108, 0.5);
  assert.ok(wide.ok && close(wide.ratio, 216 / 174));
  // Half/double time that fits once folded.
  const folded = planSync(66, 128, 0.08);
  assert.ok(folded.ok && close(folded.ratio, 64 / 66));
  const edge = planSync(100, 108, 0.08);
  assert.ok(edge.ok && close(edge.ratio, 1.08));
  assert.equal(planSync(100, 108.2, 0.08).ok, false);
  assert.deepEqual(planSync(0, 120, 0.08), { ok: false, reason: 'no-bpm' });
  // Without a range: folded only (nearest octave to 1).
  const free = planSync(100, 140);
  assert.ok(free.ok && close(free.ratio, 0.7));
});
