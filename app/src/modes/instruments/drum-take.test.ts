import assert from 'node:assert/strict';
import test from 'node:test';
import type { EngineEvent } from '../../../modules/sarau-engine/src/commands.ts';
import { DrumTakeEvents } from './drum-take.ts';

function hit(run: string, frame: number, note: number): Extract<EngineEvent, { type: 'patternEvent' }> {
  return {
    type: 'patternEvent', slot: 2, frame, begin: 0, end: 0.25,
    value: { out: 'pads', outId: 8, value: note, gain: 0.75 }, locations: [], nodeIds: [run],
  };
}

test('keeps a late audible drum hit and excludes hits cancelled by stopping the rhythm', () => {
  const recording = new DrumTakeEvents(1000, 1000);
  recording.start('run-1', 1000);
  recording.add(hit('run-1', 1220, 0));
  recording.stop('run-1', 1200);
  recording.add(hit('run-1', 1180, 1));
  recording.add(hit('run-1', 1200, 2));
  assert.deepEqual(recording.notes(1600), [
    { voice: 'drums', note: 1, offsetMs: 180, velocity: 0.75, durationMs: 120 },
  ]);
});

test('does not attribute stale hits to a restarted rhythm at the same frame', () => {
  const recording = new DrumTakeEvents(1000, 1000);
  recording.start('run-1', 1000);
  recording.stop('run-1', 1200);
  recording.start('run-2', 1200);
  recording.add(hit('run-1', 1250, 0));
  recording.add(hit('run-2', 1250, 1));
  recording.add(hit('run-2', 1700, 2));
  assert.deepEqual(recording.notes(1600), [
    { voice: 'drums', note: 1, offsetMs: 250, velocity: 0.75, durationMs: 120 },
  ]);
});

test('cuts off the recording independently of a rhythm already in progress', () => {
  const recording = new DrumTakeEvents(1000, 1000);
  recording.start('run-1', 900);
  recording.add(hit('run-1', 999, 0));
  recording.add(hit('run-1', 1000, 1));
  recording.add(hit('run-1', 1200, 2));
  assert.deepEqual(recording.notes(1200), [
    { voice: 'drums', note: 1, offsetMs: 0, velocity: 0.75, durationMs: 120 },
  ]);
});
