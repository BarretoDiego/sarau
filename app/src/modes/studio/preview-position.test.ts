import assert from 'node:assert/strict';
import { test } from 'node:test';
import { beatAtRulerPosition, formatPreviewBeat, shiftPreviewBar } from './preview-position.ts';

test('ruler taps snap to the previous beat and stay inside the arrangement', () => {
  assert.equal(beatAtRulerPosition(-5, 24), 0);
  assert.equal(beatAtRulerPosition(16, 24), 2);
  assert.equal(beatAtRulerPosition(24, 24), 4);
  assert.equal(beatAtRulerPosition(768, 24), 127);
});

test('screen reader bar actions preserve the current beat until the arrangement edge', () => {
  assert.equal(shiftPreviewBar(6, 1), 10);
  assert.equal(shiftPreviewBar(6, -1), 2);
  assert.equal(shiftPreviewBar(1, -1), 0);
  assert.equal(shiftPreviewBar(126, 1), 127);
});

test('transport displays the last beat as part of bar 32', () => {
  assert.equal(formatPreviewBeat(0), '01.1');
  assert.equal(formatPreviewBeat(127), '32.4');
});
