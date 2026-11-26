import assert from 'node:assert/strict';
import test from 'node:test';
import { parseNodeNumber } from './numeric-input.ts';

test('typing a speed factor or step count uses the displayed scale', () => {
  assert.equal(parseNodeNumber('2', 0.125, 16), 2);
  assert.equal(parseNodeNumber('8', 1, 32), 8);
});

test('decimal comma and signed decimals retain their precision', () => {
  assert.equal(parseNodeNumber(' 0,1875 ', 0.125, 16), 0.1875);
  assert.equal(parseNodeNumber('-.0625', -4, 4), -0.0625);
});

test('typing an out-of-range value stops at the actual parameter limits', () => {
  assert.equal(parseNodeNumber('0', 0.125, 16), 0.125);
  assert.equal(parseNodeNumber('50', 1, 32), 32);
});

test('empty and invalid input does not supply a replacement value', () => {
  for (const text of ['', '   ', '-', 'NaN', 'Infinity', '2,3,4', '0x2']) {
    assert.equal(parseNodeNumber(text, -1, 16), null, JSON.stringify(text));
  }
});
