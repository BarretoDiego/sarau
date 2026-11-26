import assert from 'node:assert/strict';
import { test } from 'node:test';
import { syncRefusal } from './sync-notice.ts';

test('explains a SYNC that would leave the pitch range (council #2)', () => {
  assert.equal(syncRefusal(174, 108, 0.08), 'SYNC precisaria de +24,1 %; a faixa é ±8 %');
  assert.equal(syncRefusal(100, 90, 0.08), 'SYNC precisaria de −10,0 %; a faixa é ±8 %');
  assert.equal(syncRefusal(174, 108, 0.5), null);
  assert.equal(syncRefusal(120, 124, 0.08), null);
  assert.equal(syncRefusal(0, 124, 0.08), 'SYNC precisa do BPM das duas faixas');
});
