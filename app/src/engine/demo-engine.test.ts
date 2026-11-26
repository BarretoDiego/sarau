import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DemoEngine } from './demo-engine.ts';
import type { TrackSource } from './types.ts';

const track = (id: string, bpm = 120, durationSecs = 200): TrackSource => ({ kind: 'demo', id, meta: { title: id, bpm, durationSecs, key: '8A' } });

function engine() {
  return new DemoEngine({ intervalMs: 0 });
}

test('positions advance only while playing, scaled by tempo ratio', () => {
  const e = engine();
  e.loadTrack(0, track('a'));
  e.tick(1);
  assert.equal(e.getSnapshot().decks[0].positionSecs, 0);
  e.play(0);
  e.tick(0.25); e.tick(0.25); e.tick(0.25); e.tick(0.25);
  assert.ok(Math.abs(e.getSnapshot().decks[0].positionSecs - 1) < 1e-9);
  e.setTempo(0, 1.08);
  e.tick(0.25); e.tick(0.25); e.tick(0.25); e.tick(0.25);
  assert.ok(Math.abs(e.getSnapshot().decks[0].positionSecs - 2.08) < 1e-9);
  assert.ok(Math.abs(e.getSnapshot().decks[0].effectiveBpm - 129.6) < 1e-9);
  e.pause(0);
  e.tick(0.2);
  assert.ok(Math.abs(e.getSnapshot().decks[0].positionSecs - 2.08) < 1e-9);
});

test('playback stops at the end of the track', () => {
  const e = engine();
  e.loadTrack(1, track('b', 120, 0.5));
  e.play(1);
  e.tick(0.25); e.tick(0.25); e.tick(0.25);
  const d = e.getSnapshot().decks[1];
  assert.equal(d.positionSecs, 0.5);
  assert.equal(d.playing, false);
});

test('hot cues: set, jump (starts playback), clear; empty slot jump sets it', () => {
  const e = engine();
  e.loadTrack(0, track('a'));
  e.seek(0, 30);
  e.setHotCue(0, 2);
  assert.equal(e.getSnapshot().decks[0].hotCues[2], 30);
  e.seek(0, 80);
  e.jumpHotCue(0, 2);
  assert.equal(e.getSnapshot().decks[0].positionSecs, 30);
  assert.equal(e.getSnapshot().decks[0].playing, true);
  e.clearHotCue(0, 2);
  assert.equal(e.getSnapshot().decks[0].hotCues[2], null);
  e.seek(0, 45);
  e.jumpHotCue(0, 5);
  assert.equal(e.getSnapshot().decks[0].hotCues[5], 45);
  assert.equal(e.getSnapshot().decks[0].hotCues.length, 8);
});

test('beat loop wraps playback and loop exit releases it', () => {
  const e = engine();
  e.loadTrack(0, track('a', 120));
  e.seek(0, 10);
  e.loopBeats(0, 4); // 4 beats @120 = 2 s
  const loop = e.getSnapshot().decks[0].loop;
  assert.deepEqual(loop, { active: true, startSecs: 10, endSecs: 12, beats: 4 });
  e.play(0);
  for (let i = 0; i < 10; i++) e.tick(0.25); // 2.5 s
  const pos = e.getSnapshot().decks[0].positionSecs;
  assert.ok(pos >= 10 && pos < 12, `position ${pos} should stay in loop`);
  assert.ok(Math.abs(pos - 10.5) < 1e-9);
  e.loopExit(0);
  for (let i = 0; i < 8; i++) e.tick(0.25);
  assert.ok(e.getSnapshot().decks[0].positionSecs > 12);
  assert.equal(e.getSnapshot().decks[0].loop?.active, false);
});

test('CUE: stopped sets the cue point, playing returns to it and pauses', () => {
  const e = engine();
  e.loadTrack(0, track('a'));
  e.seek(0, 20);
  e.cue(0);
  e.play(0);
  e.tick(0.25); e.tick(0.25);
  e.cue(0);
  const d = e.getSnapshot().decks[0];
  assert.equal(d.positionSecs, 20);
  assert.equal(d.playing, false);
});

test('sync matches the effective BPM of the other playing deck (half/double aware)', () => {
  const e = engine();
  e.loadTrack(0, track('a', 124));
  e.loadTrack(1, track('b', 120));
  e.play(0);
  e.setTempo(0, 1.02);
  e.sync(1);
  assert.ok(Math.abs(e.getSnapshot().decks[1].effectiveBpm - 124 * 1.02) < 1e-9);
  e.loadTrack(2, track('c', 64));
  e.sync(2);
  assert.ok(Math.abs(e.getSnapshot().decks[2].effectiveBpm * 2 - 124 * 1.02) < 1e-9);
});

test('crossfader gates the deck in the master VU', () => {
  const e = engine();
  e.loadTrack(0, track('a'));
  e.play(0);
  e.seek(0, 60);
  e.setCrossfader(-1);
  e.tick(0.01);
  assert.ok(e.getSnapshot().masterVu > 0, 'deck A audible with crossfader on A');
  e.setCrossfader(1);
  e.tick(0.01);
  assert.equal(e.getSnapshot().masterVu, 0);
  assert.equal(e.getSnapshot().crossfader, 1);
});

test('scratch moves the playhead and freezes clock advance while held', () => {
  const e = engine();
  e.loadTrack(0, track('a'));
  e.seek(0, 50);
  e.play(0);
  e.scratchStart(0);
  e.tick(0.25);
  e.scratchMove(0, -1.5);
  assert.equal(e.getSnapshot().decks[0].positionSecs, 48.5);
  e.scratchEnd(0);
  e.tick(0.25);
  assert.ok(Math.abs(e.getSnapshot().decks[0].positionSecs - 48.75) < 1e-9);
});

test('note repeat retriggers while the pad is held, at the BPM grid', () => {
  const e = engine();
  e.setBpm(120);
  e.setNoteRepeat(0, 3, '1/16', 0.5); // 0.125 s
  e.triggerPad(0, 3, 110);
  for (let i = 0; i < 8; i++) e.tick(0.0625); // 0.5 s
  assert.equal(e.repeatCount, 4);
  e.releasePad(0, 3);
  for (let i = 0; i < 8; i++) e.tick(0.0625);
  assert.equal(e.repeatCount, 4);
});

test('subscribe delivers the current snapshot immediately and unsubscribes', () => {
  const e = engine();
  let calls = 0;
  const off = e.subscribe(() => { calls += 1; });
  assert.equal(calls, 1);
  e.setCrossfader(0.3);
  assert.equal(calls, 2);
  off();
  e.setCrossfader(0.1);
  assert.equal(calls, 2);
  e.dispose();
});

test('play after the end restarts the track (council #32)', () => {
  const e = engine();
  e.loadTrack(0, track('end', 120, 0.5));
  e.play(0);
  e.tick(0.25); e.tick(0.25); e.tick(0.25);
  assert.equal(e.getSnapshot().decks[0].ended, true);
  e.play(0);
  const d = e.getSnapshot().decks[0];
  assert.equal(d.ended, false);
  assert.equal(d.positionSecs, 0);
  assert.equal(d.playing, true);
});

test('sync respects the pitch range and reports the link (council #2)', () => {
  const e = engine();
  e.loadTrack(0, track('a', 108));
  e.loadTrack(1, track('b', 174));
  e.play(0);
  e.sync(1, 0.08);
  assert.equal(e.getSnapshot().decks[1].tempoRatio, 1);
  assert.equal(e.getSnapshot().decks[1].synced, false);
  e.sync(1, 0.5);
  assert.ok(Math.abs(e.getSnapshot().decks[1].tempoRatio - 216 / 174) < 1e-9);
  assert.equal(e.getSnapshot().decks[1].synced, true);
  e.setTempo(1, 1);
  assert.equal(e.getSnapshot().decks[1].synced, false);

  // Folded link follows the master and stops at the range.
  e.loadTrack(1, track('c', 55));
  e.sync(1, 0.08);
  assert.ok(Math.abs(e.getSnapshot().decks[1].tempoRatio - 54 / 55) < 1e-9);
  e.setTempo(0, 1.2);
  e.tick(0.01);
  assert.ok(Math.abs(e.getSnapshot().decks[1].tempoRatio - 1.08) < 1e-9);
});
