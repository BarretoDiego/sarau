import assert from 'node:assert/strict';
import { test } from 'node:test';
import { completions, highlight, offsetOf } from './highlight.ts';

test('highlight colours DSL functions, methods, mini strings and marks the error range', () => {
  const src = 's("bd sd").fast(2) // beat';
  const segs = highlight(src, { start: 2, end: 9 });
  const kinds = Object.fromEntries(segs.filter(s => s.text.trim()).map(s => [s.text, s.kind]));
  assert.equal(kinds.s, 'function');
  assert.equal(kinds.fast, 'method');
  assert.equal(kinds['2'], 'number');
  assert.equal(kinds['// beat'], 'comment');
  assert.ok(segs.some(s => s.error && s.kind === 'mini'));
  assert.equal(segs.map(s => s.text).join(''), src);
});

test('autocomplete offers methods after a dot and functions elsewhere', () => {
  assert.ok(completions('s("bd").fa', 10).items.includes('fast'));
  assert.equal(completions('s("bd").fa', 10).method, true);
  assert.ok(completions('st', 2).items.includes('stack'));
  assert.equal(offsetOf('ab\ncd', 2, 2), 4);
});
