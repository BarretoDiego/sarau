import assert from 'node:assert/strict';
import test from 'node:test';
import { instrumentHeaderLayout } from './header-layout.ts';

test('the Instruments header keeps one shape for a given screen, with or without a take (#13)', () => {
  // Phone portrait: the three actions (92 BPM, Gravar, Tomada) go to their own row with text.
  assert.deepEqual(instrumentHeaderLayout({ width: 412, fontScale: 1, horizontal: false }), { stacked: true, recordText: true });
  assert.deepEqual(instrumentHeaderLayout({ width: 412, fontScale: 1.35, horizontal: false }), { stacked: true, recordText: true });
  // Too narrow for the three labels: Gravar keeps its icon and accessibility label.
  assert.deepEqual(instrumentHeaderLayout({ width: 360, fontScale: 1.35, horizontal: false }), { stacked: true, recordText: false });
  // Tablet: everything inline.
  assert.deepEqual(instrumentHeaderLayout({ width: 820, fontScale: 1, horizontal: false }), { stacked: false, recordText: true });
  // Landscape bar shares the row with the instrument tabs.
  assert.equal(instrumentHeaderLayout({ width: 900, fontScale: 1, horizontal: true }).recordText, true);
  assert.equal(instrumentHeaderLayout({ width: 600, fontScale: 1.35, horizontal: true }).recordText, false);
});
