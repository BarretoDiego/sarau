import assert from 'node:assert/strict';
import test from 'node:test';
import { createDsl } from '../../code/dsl.ts';
import { evaluate } from '../../code/sandbox.ts';
import { DETACHED_PREFIX, describePatternOutput, sourceForGraph } from './pattern-project.ts';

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

test('graph edits keep comments, the tempo line and multi-line layout (#18)', () => {
  const previous = [
    '// Meu beat',
    'setbpm(92)',
    'stack(',
    '  // bumbo',
    '  s("bd*2").gain(1),',
    '  s("~ sd").gain(0.9) // caixa',
    ').pads(0)',
  ].join('\n');
  const before = evaluate(previous);
  assert.ok(before.ok);
  const source = sourceForGraph(before.pattern, before.cps, { previous });
  assert.equal(source, previous);
  const after = evaluate(source);
  assert.ok(after.ok);
  assert.deepEqual(after.pattern, before.pattern);
  assert.equal(after.cps, before.cps);
});

test('comments whose line changed move to the top instead of being dropped', () => {
  const previous = 's("bd").fast(2) // rápido\n';
  const edited = evaluate('s("bd").fast(3)');
  assert.ok(edited.ok);
  assert.equal(sourceForGraph(edited.pattern, undefined, { previous }), '// rápido\ns("bd").fast(3)');
});

test('detached nodes become "// nó desconectado" comments and old ones are not duplicated', () => {
  const { s } = createDsl();
  const first = sourceForGraph(s('bd').pads(0).ast, undefined, { detached: [s('hh').slow(2).ast] });
  assert.equal(first, `s("bd").pads(0)\n${DETACHED_PREFIX}s("hh").slow(2)`);
  const again = sourceForGraph(s('bd').pads(0).ast, undefined, { previous: first });
  assert.equal(again, 's("bd").pads(0)');
  const result = evaluate(first);
  assert.ok(result.ok);
  assert.deepEqual(result.pattern, s('bd').pads(0).ast);
});

test('shared tempo: only the top-level setbpm/setcps number changes', async () => {
  const { withTempoLine, codeTempoBpm, cpsForBpm } = await import('./pattern-project.ts');
  assert.equal(withTempoLine('// beat\nsetbpm(92) // lento\ns("bd")', 93.5), '// beat\nsetbpm(93.5) // lento\ns("bd")');
  assert.equal(withTempoLine('setcps(0.5)\ns("bd")', 120), 'setcps(0.5)\ns("bd")');
  assert.equal(withTempoLine('setcps(0.5)\ns("bd")', 96), 'setcps(0.4)\ns("bd")');
  assert.equal(withTempoLine('stack(\nsetbpm(90)\n)', 100), 'stack(\nsetbpm(90)\n)', 'nested lines are not tempo statements');
  assert.equal(withTempoLine('s("bd")', 100), 's("bd")');
  const result = evaluate(withTempoLine('setbpm(92)\ns("bd")', 93.5));
  assert.ok(result.ok);
  assert.equal(result.cps, cpsForBpm(93.5));
  assert.equal(codeTempoBpm(result.cps), 93.5);
  assert.equal(codeTempoBpm(undefined), null);
});
