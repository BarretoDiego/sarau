import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deepEqual, normalize } from './ast.ts';
import { createDsl } from './dsl.ts';
import { printCode } from './print.ts';
import { evaluate, rewrite } from './sandbox.ts';

const ok = (code: string) => {
  const r = evaluate(code, { timeoutMs: 1000 });
  assert.ok(r.ok, r.ok ? '' : `${code}: ${r.error.message} @${r.error.line}:${r.error.col}`);
  return r;
};
const fail = (code: string) => {
  const r = evaluate(code, { timeoutMs: 150 });
  assert.ok(!r.ok, `${code} should fail`);
  return r.error;
};

test('evaluates Strudel-style code into the AST (double quotes are mini-notation)', () => {
  const r = ok('s("bd*2 [~ sd] hh*4").bank("acervo:kit-808")');
  const { s } = createDsl();
  assert.ok(deepEqual(r.pattern, s('bd*2 [~ sd] hh*4').bank('acervo:kit-808').ast));
  assert.equal(r.miniRanges.length, 2);
  assert.ok(deepEqual(normalize(ok('"a b".rev()').pattern), { type: 'rev', child: { type: 'seq', children: [{ type: 'atom', value: 'a' }, { type: 'atom', value: 'b' }] } }));
});

test('statements, variables, loops and play(): the last expression or the played patterns', () => {
  const r = ok('const kick = s("bd*4")\nconst hats = s("hh*8").gain(0.6)\nstack(kick, hats)');
  assert.equal(r.pattern.type, 'stack');
  const loop = ok('let parts = []\nfor (let i = 0; i < 3; i++) { parts.push(s("bd").fast(i + 1)) }\ncat(...parts)');
  assert.equal(loop.pattern.type, 'slowcat');
  const played = ok('play(s("bd"));\nplay(s("hh*2"));');
  assert.equal(played.pattern.type, 'stack');
  assert.equal(ok('setbpm(120)\ns("bd")').cps, 0.5);
});

test('printed code evaluates back to the same AST', () => {
  const { s, note, stack } = createDsl();
  for (const p of [
    s('bd*2 [~ sd]').fast(2).gain('<0.8 1>').ast,
    note('c3 e3 g3').every(4, x => x.rev()).off(0.125, x => x.gain(0.5)).pads(0).ast,
    stack(s('bd(3,8,2)'), s('hh*8').degradeBy(0.2).pan('<0 1>')).inst('violao').ast,
  ]) {
    assert.ok(deepEqual(normalize(ok(printCode(p)).pattern), normalize(p)), printCode(p));
  }
});

test('sandbox blocks globals, network, constructors and eval', () => {
  assert.match(fail("fetch('https://example.org')").message, /fetch|function|undefined/i);
  assert.match(fail('require("fs")').message, /require/);
  assert.match(fail('globalThis.process').message, /globalThis/);
  assert.match(fail('(() => {}).constructor("return 1")()').message, /constructor/);
  assert.match(fail('eval("1")').message, /eval/);
  assert.match(fail('setTimeout(() => {}, 1)').message, /setTimeout|function/i);
  assert.match(fail('Object.keys({})').message, /Object/);
  // nomes globais que existem no runtime ficam indefinidos
  const r = evaluate("typeof fetch === 'undefined' && typeof Buffer === 'undefined' && typeof setTimeout === 'undefined' && typeof URL === 'undefined' ? s(\"ok\") : s(\"leak\")", { timeoutMs: 500 });
  assert.ok(r.ok);
  if (r.ok) assert.equal(JSON.stringify(r.pattern).includes('leak'), false);
  // acesso computado ao construtor também falha (constructor desligado durante a execução)
  const computed = fail('const k = "constr" + "uctor"; [][k][k]("return globalThis")()');
  assert.ok(computed.message.length > 0);
});

test('infinite loops and huge patterns are stopped', () => {
  assert.match(fail('while (true) {}').message, /ms/);
  assert.match(fail('for (;;) {}').message, /ms/);
  assert.match(fail('let x = 0\ndo { x++ } while (true)').message, /ms/);
  assert.match(evaluate('let p = s("bd"); for (let i = 0; i < 1e6; i++) p = p.fast(2); p', { timeoutMs: 5000, maxNodes: 2000 }).ok ? 'no' : 'grande', /grande/);
});

test('errors point at line and column (mini-notation and runtime)', () => {
  const e = fail('stack(\n  s("bd [sd"),\n  s("hh")\n)');
  assert.equal(e.line, 2);
  assert.equal(e.col, 9);
  assert.match(e.message, /unclosed/);
  const unknown = fail('s("bd")\n  .nope(2)');
  assert.match(unknown.message, /nope|function/);
  const noPattern = fail('1 + 1');
  assert.match(noPattern.message, /padrão/);
});

test('incomplete code reports syntax in Portuguese at the end of the user source', () => {
  const problem = fail('s(');
  assert.equal(problem.line, 1);
  assert.equal(problem.col, 3);
  assert.match(problem.message, /expressão incompleta/i);
  assert.doesNotMatch(problem.message, /SyntaxError|\d+:\d+/);
});

test('Hermes syntax diagnostics hide their generated line and column', context => {
  context.mock.method(globalThis, 'Function', function invalidExpression() {
    throw new SyntaxError('3:1:invalid expression');
  });

  const problem = fail('s(');
  assert.equal(problem.line, 1);
  assert.equal(problem.col, 3);
  assert.equal(problem.message, 'Expressão incompleta. Revise os delimitadores.');
});

test('generated source offsets map back across rewritten mini-notation and newlines', () => {
  const source = 's(`bd\nsd`)\n  .fast(2)';
  const rewritten = rewrite(source);
  assert.equal(rewritten.code.split('\n').length, 2);
  assert.equal(rewritten.sourceOffset(rewritten.code.indexOf('.fast')), source.indexOf('.fast'));
  assert.equal(rewritten.sourceOffset(rewritten.code.indexOf('__mini')), source.indexOf('`'));
});
