import assert from 'node:assert/strict';
import { test } from 'node:test';
import { librarySheetDetents, settleDetent } from './sheet-policy.ts';

test('portrait opens at half and can grow to just under the status bar', () => {
  assert.deepEqual(librarySheetDetents({ width: 400, height: 900, topInset: 40 }), { half: 558, full: 852, start: 'half' });
});

test('large text and landscape open full', () => {
  assert.equal(librarySheetDetents({ width: 400, height: 900, fontScale: 1.35 }).start, 'full');
  const landscape = librarySheetDetents({ width: 900, height: 400, topInset: 0 });
  assert.equal(landscape.start, 'full');
  assert.equal(landscape.half, landscape.full);
});

test('release snaps by position and fling', () => {
  const d = { half: 500, full: 850, start: 'half' as const };
  assert.equal(settleDetent(d, 720, 0), 'full');
  assert.equal(settleDetent(d, 600, 0), 'half');
  assert.equal(settleDetent(d, 280, 0), 'close');
  assert.equal(settleDetent(d, 520, -1200), 'full');
  assert.equal(settleDetent(d, 800, 1200), 'half', 'a fling down from full stops at half');
  assert.equal(settleDetent(d, 450, 1200), 'close', 'a fling down from half closes');
  assert.equal(settleDetent({ half: 380, full: 380, start: 'full' }, 360, 1200), 'close');
});
