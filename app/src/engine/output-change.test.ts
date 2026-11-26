import assert from 'node:assert/strict';
import test from 'node:test';
import { outputChangeStoppedPlayback } from '../../modules/sarau-engine/src/output-change.ts';

test('native silencing reasons stop the UI transports', () => {
  for (const reason of ['focus-loss', 'route-lost', 'interruptionBegan']) {
    assert.equal(outputChangeStoppedPlayback({ reason, running: true }), true, reason);
  }
});

test('a stopped output stops playback whatever the reason', () => {
  assert.equal(outputChangeStoppedPlayback({ reason: 'mediaServicesReset', running: false, message: 'no device' }), true);
});

test('a restart on a new route keeps the performance going', () => {
  for (const reason of ['newDeviceAvailable', 'override', 'routeConfigurationChange', 'interruptionEnded']) {
    assert.equal(outputChangeStoppedPlayback({ reason, running: true }), false, reason);
  }
});
