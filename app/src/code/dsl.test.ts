import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deepEqual, toJson, withoutSpans, type Pattern } from './ast.ts';
import { createDsl } from './dsl.ts';
import { printCode } from './print.ts';

const { s, note, stack, cat, seq, silence, timeCat, pure, mini } = createDsl();
const strip = (p: Pattern) => withoutSpans(p);
const atom = (value: string | number): Pattern => ({ type: 'atom', value });

test('sources and controls build the same AST as the Rust builders', () => {
  const p = s('bd*2').gain(0.8).ast;
  assert.ok(deepEqual(strip(p), {
    type: 'control', name: 'gain', value: 0.8,
    child: { type: 'control', name: 's', value: { type: 'fast', factor: 2, child: atom('bd') } },
  }));
  assert.ok(deepEqual(strip(s('bd').gain('<0.8 1>').ast), {
    type: 'control', name: 'gain', value: { type: 'slowcat', children: [atom(0.8), atom(1)] },
    child: { type: 'control', name: 's', value: atom('bd') },
  }));
});

test('transforms, every/off with arrow functions, euclid, degradeBy and outputs', () => {
  const p = note('c3 e3').every(4, x => x.rev()).off(0.125, x => x.gain(0.5)).euclid(3, 8).degradeBy(0.3).pads(1).ast;
  const want: Pattern = {
    type: 'output', target: { kind: 'pads', bank: 1 },
    child: { type: 'degradeBy', amount: 0.3, child: { type: 'euclid', pulses: 3, steps: 8, rotation: 0,
      child: { type: 'off', amount: 0.125, transform: { type: 'fn', body: { type: 'control', name: 'gain', value: 0.5, child: { type: 'arg' } } },
        child: { type: 'every', n: 4, transform: { type: 'fn', body: { type: 'rev', child: { type: 'arg' } } },
          child: { type: 'control', name: 'note', value: { type: 'seq', children: [atom('c3'), atom('e3')] } } } } } },
  };
  assert.ok(deepEqual(strip(p), want), JSON.stringify(strip(p)));
  assert.match(toJson(p), /^\{"schema":1,"root":\{"type":"output","target":\{"kind":"pads","bank":1\}/);
});

test('combinators: stack, cat, seq, timeCat, silence, pure, arrays', () => {
  assert.ok(deepEqual(strip(stack(s('bd'), 'hh*2').ast), { type: 'stack', children: [
    { type: 'control', name: 's', value: atom('bd') }, { type: 'fast', factor: 2, child: atom('hh') }] }));
  assert.ok(deepEqual(strip(cat('a', 'b').ast), { type: 'slowcat', children: [atom('a'), atom('b')] }));
  assert.ok(deepEqual(strip(seq('a', ['b', 'c']).ast), { type: 'seq', children: [atom('a'), { type: 'seq', children: [atom('b'), atom('c')] }] }));
  assert.ok(deepEqual(timeCat([3, 'a'], [1, 'b']).ast, { type: 'seq', children: [{ ...atom('a'), span: { start: 0, end: 1 } }, { ...atom('b'), span: { start: 0, end: 1 } }], weights: [3, 1] }));
  assert.deepEqual(silence.ast, { type: 'silence' });
  assert.deepEqual(pure('bd sd').ast, atom('bd sd'));
  assert.equal(s('bd').inst('violao').ast.type, 'output');
  assert.throws(() => s('bd').pads(9));
});

test('printer mirrors print.rs', () => {
  assert.equal(printCode(s('bd*2 [~ sd]').fast(2).gain('<0.8 1>').ast), 's("bd*2 [~ sd]").fast(2).gain("<0.8 1>")');
  assert.equal(printCode(note('c3 e3 g3').every(4, x => x.rev()).off(0.125, x => x.gain(0.5)).pads(0).ast),
    'note("c3 e3 g3").every(4, x => x.rev()).off(0.125, x => x.gain(0.5)).pads(0)');
  assert.equal(printCode(s('bd').every(2, x => x.every(3, y => y.fast(2))).ast), 's("bd").every(2, x => x.every(3, y => y.fast(2)))');
  assert.equal(printCode(stack(s('bd(3,8)'), mini('a b').rev()).ast), 'stack(s("bd(3,8)"), "a b".rev())');
  assert.equal(printCode(s('bd').euclidRot(3, 8, 2).ast), 's("bd").euclidRot(3, 8, 2)');
  assert.equal(printCode(pure('bd sd').ast), 'pure("bd sd")');
  assert.equal(printCode(s('bd').track('Beat 1').ast), 's("bd").track("Beat 1")');
  assert.equal(printCode(timeCat([3, s('a')], [1, s('b')]).ast), 'timeCat([3, s("a")], [1, s("b")])');
});
