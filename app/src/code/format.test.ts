import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deepEqual, normalize } from './ast.ts';
import { createDsl } from './dsl.ts';
import { flatDoc, formatCode, toDoc } from './format.ts';
import { printCode } from './print.ts';
import { evaluate } from './sandbox.ts';
import { EXAMPLES } from '../modes/code/examples.ts';

const ok = (code: string) => {
  const r = evaluate(code, { timeoutMs: 1000 });
  assert.ok(r.ok, r.ok ? '' : `${code}: ${r.error.message} @${r.error.line}:${r.error.col}`);
  return r;
};

test('the formatter reproduces the hand-written examples line by line', () => {
  for (const example of EXAMPLES) {
    const expression = example.code.split('\n').filter(line => !line.startsWith('//') && !line.startsWith('setbpm')).join('\n');
    assert.equal(formatCode(ok(example.code).pattern), expression, example.title);
  }
});

test('stack with several layers always breaks; short chains stay on one line', () => {
  const { s, stack } = createDsl();
  assert.equal(formatCode(stack(s('bd'), s('sd')).ast), 'stack(\n  s("bd"),\n  s("sd")\n)');
  assert.equal(formatCode(s('bd sd').fast(2).pads(0).ast), 's("bd sd").fast(2).pads(0)');
  assert.equal(formatCode(stack(s('bd')).ast), 'stack(s("bd"))');
});

test('long chains break one method per line and nested stacks indent', () => {
  const { s, stack, note } = createDsl();
  const nested = stack(stack(s('bd'), s('sd')).fast(2), note('c3 e3 g3 b3 c4 e4').off(0.125, x => x.gain(0.5)).inst('violao')).pads(1).ast;
  const text = formatCode(nested);
  assert.equal(text, [
    'stack(',
    '  stack(',
    '    s("bd"),',
    '    s("sd")',
    '  ).fast(2),',
    '  note("c3 e3 g3 b3 c4 e4")',
    '    .off(0.125, x => x.gain(0.5))',
    '    .inst("violao")',
    ').pads(1)',
  ].join('\n'));
  assert.ok(deepEqual(normalize(ok(text).pattern), normalize(nested)));
  assert.ok(text.split('\n').every(line => line.length <= 72), text);
});

test('flat layout is byte-identical to printCode (print.rs mirror)', () => {
  const { s, note, stack, timeCat } = createDsl();
  for (const p of [
    s('bd*2 [~ sd]').fast(2).gain('<0.8 1>').ast,
    note('c3 e3 g3').every(4, x => x.rev()).off(0.125, x => x.gain(0.5)).pads(0).ast,
    s('bd').every(2, x => x.every(3, y => y.fast(2))).ast,
    stack(s('bd(3,8,2)'), s('hh*8').degradeBy(0.2).pan('<0 1>')).inst('violao').ast,
    timeCat([3, s('a')], [1, s('b')]).ast,
    s('bd').euclidRot(3, 8, 2).track('Beat 1').ast,
  ]) {
    assert.equal(flatDoc(toDoc(p)), printCode(p));
  }
});
