import assert from 'node:assert/strict';
import test from 'node:test';
import { DemoEngine } from '../../engine/demo-engine.ts';
import { TakeAudio } from './take-audio.ts';

const engine = () => new DemoEngine({ intervalMs: 0 });

test('the take records the master and stops only its own recording', async () => {
  const e = engine();
  const take = new TakeAudio(e);
  const started = await take.start();
  assert.equal(started.kind, 'recording');
  assert.equal(e.getRecording()?.label, 'instrumentos');
  const saved = await take.stop();
  assert.equal(saved?.path, started.kind === 'recording' ? started.path : '');
  assert.equal(e.getRecording(), null);
  e.dispose();
});

test('with a DJ set already recording, the take is MIDI-only and finishing it keeps the set going', async () => {
  const e = engine();
  const { path } = await e.startRecording('dj');
  const take = new TakeAudio(e);
  assert.deepEqual(await take.start(), { kind: 'midi-only' });
  assert.equal(await take.stop(), null);
  assert.equal(e.getRecording()?.path, path);
  e.dispose();
});

test('a double tap (stop before the start resolves) never leaves the audio recording', async () => {
  const e = engine();
  const busy: boolean[] = [];
  const take = new TakeAudio(e, 'instrumentos', value => busy.push(value));
  const start = take.start();
  assert.equal(take.busy, true);
  const stop = take.stop();
  assert.equal((await start).kind, 'recording');
  assert.ok(await stop);
  assert.equal(e.getRecording(), null);
  assert.equal(take.busy, false);
  assert.deepEqual(busy, [true, false]);
  e.dispose();
});

test('if someone else stopped the take audio and started another recording, the take leaves it alone', async () => {
  const e = engine();
  const take = new TakeAudio(e);
  await take.start();
  await e.stopRecording();
  const { path } = await e.startRecording('pads');
  assert.equal(await take.stop(), null);
  assert.equal(e.getRecording()?.path, path);
  e.dispose();
});

test('a refused start is reported and leaves nothing owned', async () => {
  const e = engine();
  const take = new TakeAudio({
    getRecording: () => null,
    startRecording: () => Promise.reject(new Error('O motor recusou a gravação: busy')),
    stopRecording: () => Promise.reject(new Error('unexpected stop')),
  });
  assert.deepEqual(await take.start(), { kind: 'failed', message: 'O motor recusou a gravação: busy' });
  assert.equal(take.path, null);
  assert.equal(await take.stop(), null);
  e.dispose();
});
