import assert from 'node:assert/strict';
import test from 'node:test';
import { finishTake, InstrumentCueQueue, instrumentHits, instrumentPad, instrumentReplayStatus, MELODIC_VOICES, type RecordedNote } from './instrument-playback.ts';

test('instrument slots stay outside pads A–H and give each timbre a separate range', () => {
  const notes = MELODIC_VOICES.flatMap(voice => Array.from({ length: 48 }, (_, pitch) => instrumentPad(voice, 36 + pitch)));
  const drums = Array.from({ length: 8 }, (_, piece) => instrumentPad('drums', piece));
  assert.equal(new Set([...notes, ...drums]).size, 296);
  assert.equal(notes[0], 144);
  assert.equal(notes.at(-1), 431);
  assert.equal(drums[0], 128);
  assert.equal(instrumentPad('piano', 84), null);
});

test('a repeated note releases before its next onset on the same frame', () => {
  const hits = instrumentHits([
    { voice: 'piano', note: 60, durationMs: 120 },
    { voice: 'piano', note: 60, offsetMs: 120, durationMs: 180 },
    { voice: 'drums', note: 0, offsetMs: 120, velocity: 0.5 },
  ]);
  assert.deepEqual(hits.map(hit => [hit.offsetMs, hit.velocity]), [[0, 0.8], [120, null], [120, 0.8], [120, 0.5], [300, null]]);
});

function playbackFixture() {
  const queue = new InstrumentCueQueue();
  const heldPads = new Map<number, number>();
  const sent: { frame: number; velocity: number | null }[] = [];
  const note = { voice: 'nylon', note: 60 } as const;
  const pad = instrumentPad(note.voice, note.note)!;
  const pulse = (frame: number) => {
    assert.equal(queue.flush(frame, frame + 100, heldPads, (currentPad, velocity, at) => {
      assert.equal(currentPad, pad);
      sent.push({ frame: at, velocity });
      return true;
    }), true);
  };
  return { queue, heldPads, pulse, sent, note, pad };
}

test('overlapping scheduled strums release once after the later note ends', () => {
  const { queue, pulse, sent, note, pad } = playbackFixture();
  queue.enqueue(instrumentHits([
    { ...note, durationMs: 410 },
    { ...note, offsetMs: 130, durationMs: 410 },
  ]), 0, 1000);
  pulse(0);
  pulse(40);
  pulse(410);
  assert.equal(queue.isSounding(pad), true);
  assert.deepEqual(sent, [{ frame: 0, velocity: 0.8 }, { frame: 130, velocity: 0.8 }]);
  pulse(540);
  assert.deepEqual(sent.at(-1), { frame: 540, velocity: null });
  assert.equal(sent.length, 3);
});

test('a newly queued strum can extend a gate even after its earlier release enters lookahead', () => {
  const { queue, pulse, sent, note } = playbackFixture();
  queue.enqueue(instrumentHits([{ ...note, durationMs: 410 }]), 0, 1000);
  pulse(0);
  pulse(350);
  assert.deepEqual(sent, [{ frame: 0, velocity: 0.8 }]);
  queue.enqueue(instrumentHits([{ ...note, durationMs: 170 }]), 370, 1000);
  pulse(352);
  pulse(410);
  assert.deepEqual(sent, [{ frame: 0, velocity: 0.8 }, { frame: 370, velocity: 0.8 }]);
  pulse(540);
  assert.deepEqual(sent.at(-1), { frame: 540, velocity: null });
  assert.equal(sent.length, 3);
});

test('a timed release waits for a held key, and a held key can see a sounding timed strum', () => {
  const { queue, heldPads, pulse, sent, note, pad } = playbackFixture();
  queue.enqueue(instrumentHits([{ ...note, offsetMs: 50, durationMs: 85 }]), 0, 1000);
  heldPads.set(pad, 1);
  pulse(0);
  assert.equal(queue.isSounding(pad), false);
  pulse(70);
  assert.equal(queue.isSounding(pad), true);
  pulse(135);
  assert.equal(queue.isSounding(pad), false);
  assert.deepEqual(sent, [{ frame: 50, velocity: 0.8 }]);
});

test('contiguous scheduled notes dispatch the release before the next attack', () => {
  const { queue, pulse, sent, note } = playbackFixture();
  queue.enqueue(instrumentHits([{ ...note, durationMs: 60 }, { ...note, offsetMs: 60 }]), 0, 1000);
  pulse(0);
  assert.deepEqual(sent, [{ frame: 0, velocity: 0.8 }]);
  pulse(66);
  assert.deepEqual(sent, [{ frame: 0, velocity: 0.8 }, { frame: 66, velocity: null }, { frame: 66, velocity: 0.8 }]);
});

test('a finished recording excludes hits queued past its end and clips held notes', () => {
  const note: RecordedNote = { voice: 'strings', note: 60, velocity: 0.5, offsetMs: 0, durationMs: 120 };
  assert.deepEqual(finishTake([{ ...note, offsetMs: 40 }, { ...note, offsetMs: 125 }], 100), [
    { ...note, offsetMs: 40, durationMs: 60 },
  ]);
});

test('a take releases playback only after queued hits and the final voice have finished', () => {
  const replay = { earliestEndFrame: 1_450, timeoutAt: 4_000 };
  assert.equal(instrumentReplayStatus(replay, { frame: 1_000, activeVoices: 0 }, false, 1_000), 'playing');
  assert.equal(instrumentReplayStatus(replay, { frame: 1_450, activeVoices: 0 }, true, 1_450), 'playing');
  assert.equal(instrumentReplayStatus(replay, { frame: 2_500, activeVoices: 1 }, false, 2_500), 'playing');
  assert.equal(instrumentReplayStatus(replay, { frame: 2_880, activeVoices: 0 }, false, 2_880), 'complete');
});

test('a stalled engine cannot keep ownership of take playback indefinitely', () => {
  const replay = { earliestEndFrame: 1_450, timeoutAt: 4_000 };
  assert.equal(instrumentReplayStatus(replay, { frame: 900, activeVoices: 0 }, true, 4_000), 'stalled');
  assert.equal(instrumentReplayStatus(replay, { frame: 2_000, activeVoices: 1 }, false, 4_000), 'stalled');
  assert.equal(instrumentReplayStatus(replay, { frame: 2_000, activeVoices: 0 }, false, 4_000), 'complete');
});
