import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { deepEqual, withoutSpans } from './ast.ts';
import { MiniParseError, parseMini, printMini, rustFloat } from './mini.ts';
import { printCode } from './print.ts';

type Golden = { src: string; doc?: { schema: number; root: unknown }; printMini?: string | null; code?: string; error?: { message: string; span: { start: number; end: number }; line: number; col: number } };
const goldens = JSON.parse(readFileSync(new URL('./fixtures/mini-golden.json', import.meta.url), 'utf8')) as Golden[];

test(`mini parser matches the Rust ssa-pattern goldens (${goldens.length} cases)`, () => {
  assert.ok(goldens.length >= 30);
  for (const g of goldens) {
    if (g.error) {
      assert.throws(() => parseMini(g.src), (e: unknown) => {
        assert.ok(e instanceof MiniParseError, `${JSON.stringify(g.src)} should be a MiniParseError`);
        assert.deepEqual({ message: e.message, span: e.span, line: e.line, col: e.col }, g.error, JSON.stringify(g.src));
        return true;
      });
      continue;
    }
    const ast = parseMini(g.src);
    assert.ok(deepEqual(JSON.parse(JSON.stringify({ schema: 1, root: ast })), g.doc), `${JSON.stringify(g.src)}\n got ${JSON.stringify(ast)}\nwant ${JSON.stringify(g.doc?.root)}`);
    assert.equal(printMini(ast), g.printMini, `printMini ${JSON.stringify(g.src)}`);
    assert.equal(printCode({ type: 'control', name: 's', value: ast }), g.code, `printCode ${JSON.stringify(g.src)}`);
  }
});

test('mini print → parse round trip on the golden inputs', () => {
  for (const g of goldens) {
    if (g.error) continue;
    const ast = withoutSpans(parseMini(g.src));
    const printed = printMini(ast)!;
    assert.ok(deepEqual(withoutSpans(parseMini(printed)), ast), `${g.src} → ${printed}`);
  }
});

test('rustFloat mirrors Rust f64 Display (never exponential)', () => {
  assert.equal(rustFloat(2), '2');
  assert.equal(rustFloat(0.125), '0.125');
  assert.equal(rustFloat(1e21), '1000000000000000000000');
  assert.equal(rustFloat(1.5e-7), '0.00000015');
  assert.equal(rustFloat(-0), '-0');
  assert.equal(rustFloat(Infinity), 'inf');
});
