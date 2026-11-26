import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDsl } from './dsl.ts';
import { DemoPatternService, demoPadFor, demoQuery } from './pattern-service.ts';

const { s, stack, mini } = createDsl();
const starts = (p: Parameters<typeof demoQuery>[0], b = 0, e = 1) => demoQuery(p, b, e).haps.map(h => h.begin);

test('demo evaluator: seq, nested seq, fast/slow, stack and slowcat (demo-only subset)', () => {
  assert.deepEqual(starts(mini('bd*2 [~ sd]').ast), [0, 0.25, 0.75]);
  assert.deepEqual(starts(mini('bd sd hh').ast).map(x => +x.toFixed(6)), [0, 0.333333, 0.666667]);
  assert.deepEqual(starts(mini('bd/2').ast, 0, 2), [0]);
  assert.deepEqual(starts(stack(s('bd'), s('hh*2')).ast), [0, 0, 0.5]);
  const alt = demoQuery(mini('<a b c>').ast, 0, 3).haps.map(h => h.value.value);
  assert.deepEqual(alt, ['a', 'b', 'c']);
  assert.deepEqual(starts(mini('bd@3 sd').ast), [0, 0.75]);
});

test('demo evaluator labels controls and outputs, and flags what it does not implement', () => {
  const r = demoQuery(s('bd:3').gain(0.5).pads(2).ast, 0, 1);
  assert.deepEqual(r.haps[0].value, { s: 'bd', n: 3, gain: 0.5, out: 'pads', outId: 2 });
  assert.equal(r.approximate, false);
  assert.equal(demoQuery(s('bd').rev().ast, 0, 1).approximate, true);
  assert.deepEqual(demoPadFor(r.haps[0]), { bank: 2, pad: 0, velocity: 50 });
});

test('demo scheduler fires pads ahead of the clock and swaps patterns on the next cycle', () => {
  let now = 0;
  const fired: number[] = [];
  const svc = new DemoPatternService((_b, pad) => fired.push(pad), () => now, fn => fn());
  svc.setCps(1);
  svc.schedule(s('bd sd').ast, 'cycle');
  for (now = 0; now < 1000; now += 25) svc.tick();
  svc.schedule(s('hh').ast, 'cycle');
  for (; now < 2000; now += 25) svc.tick();
  svc.stop();
  assert.ok(fired.includes(0) && fired.includes(1), JSON.stringify(fired));
  assert.ok(fired.includes(2), 'new pattern plays after the boundary');
});

test('stopping and restarting demo playback drops notes queued before stop', () => {
  let now = 0;
  const deferred: Array<() => void> = [];
  const fired: number[] = [];
  const svc = new DemoPatternService((_bank, pad) => fired.push(pad), () => now, fn => deferred.push(fn));
  svc.setCps(1);
  try {
    svc.schedule(s('bd sd').ast, 'cycle');
    now = 450;
    svc.tick();
    assert.equal(deferred.length, 1, 'second note is inside the lookahead');

    svc.stop();
    svc.schedule(s('hh').ast, 'cycle');
    deferred[0]();
    assert.deepEqual(fired, []);
  } finally {
    svc.stop();
  }
});
