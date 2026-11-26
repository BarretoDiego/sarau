import assert from 'node:assert/strict';
import test from 'node:test';
import { createDsl } from '../../code/dsl.ts';
import { evaluate } from '../../code/sandbox.ts';
import { describePatternOutput, sourceForGraph } from './pattern-project.ts';

const { note, s, stack } = createDsl();

test('graph edits preserve the explicit tempo when generating editable source', () => {
  const before = evaluate('setbpm(92)\ns("bd sd").pads(2)');
  assert.ok(before.ok);
  const source = sourceForGraph(before.pattern, before.cps);
  const after = evaluate(source);
  assert.ok(after.ok);
  assert.equal(after.cps, 92 / 240);
  assert.deepEqual(after.pattern, before.pattern);
  assert.match(sourceForGraph(before.pattern), /^s\(/);
});

test('output hint reports actual bank selection and preview-only targets', () => {
  assert.equal(describePatternOutput(s('bd sd').pads(2).ast), 'Usa samples do banco C');
  assert.equal(describePatternOutput(stack(s('bd'), s('sd').pads(7)).ast), 'Usa samples dos bancos A, H');
  assert.equal(describePatternOutput(note('c3').inst('violao').ast), 'Saída em prévia visual');
  assert.equal(describePatternOutput(s('bd').track('Música').pads(1).ast), 'Usa samples do banco B');
  assert.equal(describePatternOutput(stack(s('bd').pads(2), note('c3').inst('violao')).ast), 'Pads e saídas em prévia');
});
