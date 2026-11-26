import assert from 'node:assert/strict';
import test from 'node:test';
import type { InstrumentNativeModule } from './instrument-api.ts';
import { createNativeRecordingApi } from './recording-api.ts';
import { recordingFileName, type RecordingEnded, type RecordingState } from './types.ts';

/** Módulo falso: `recordStart`/`recordStop` devolvem o job como o motor (o stop devolve o job da gravação). */
function fakeModule() {
  const sent: Record<string, unknown>[] = [];
  const listeners = new Set<(payload: { json: string }) => void>();
  let job = 0;
  let active = 0;
  let refuse = false;
  const mod = {
    command(json: string) {
      const command = JSON.parse(json) as Record<string, unknown>;
      sent.push(command);
      if (refuse) return -10;
      if (command.type === 'recordStart') { active = ++job; return active; }
      if (command.type === 'recordStop') { const stopped = active; active = 0; return stopped || -2; }
      return 0;
    },
    lastError: () => 'busy',
    downloadToCache: async () => '',
    addListener(_name: string, fn: (payload: { json: string }) => void) { listeners.add(fn); return { remove() { listeners.delete(fn); } }; },
  } as unknown as InstrumentNativeModule;
  const event = (payload: Record<string, unknown>) => listeners.forEach(fn => fn({ json: JSON.stringify(payload) }));
  const stopped = (jobId: number, path: string, extra: Record<string, unknown> = {}) => event({
    type: 'recordStopped', job: jobId, path, durationSecs: 2, frames: 96_000, bytes: 576_044, overruns: 0, limitReached: false, reason: 'user', ...extra,
  });
  return { mod, sent, event, stopped, setRefuse(value: boolean) { refuse = value; } };
}

function api(fake: ReturnType<typeof fakeModule>, at = () => new Date(2026, 10, 26, 14, 30, 5, 7)) {
  const errors: string[] = [];
  const recording = createNativeRecordingApi(fake.mod, { recordingsDir: () => '/docs/recordings/', now: at, onError: m => errors.push(m) });
  const ended: RecordingEnded[] = [];
  recording.subscribeRecordingEnded?.(notice => ended.push(notice));
  return { recording, ended, errors };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

test('file names carry milliseconds, so two takes in the same second never share a path', () => {
  const a = recordingFileName('Instrumentos', new Date(2026, 10, 26, 14, 30, 5, 7));
  const b = recordingFileName('Instrumentos', new Date(2026, 10, 26, 14, 30, 5, 912));
  assert.equal(a, 'sarau-instrumentos-20261126-143005-007.wav');
  assert.notEqual(a, b);
});

test('start → stop → start in the same second uses distinct paths and resolves with overruns', async () => {
  const fake = fakeModule();
  let ms = 0;
  const { recording } = api(fake, () => new Date(2026, 10, 26, 14, 30, 5, ms++));
  const first = recording.startRecording('dj');
  fake.event({ type: 'recordStarted', job: 1, path: (fake.sent[0] as { path: string }).path });
  const { path: firstPath } = await first;
  assert.deepEqual({ ...recording.getRecording(), startedAt: 0 }, { startedAt: 0, path: firstPath, label: 'dj' });
  const stop = recording.stopRecording();
  fake.stopped(1, firstPath, { overruns: 480, limitReached: false });
  assert.deepEqual(await stop, { path: firstPath, durationSecs: 2, bytes: 576_044, overruns: 480, limitReached: false });
  assert.equal(recording.getRecording(), null);

  const second = recording.startRecording('dj');
  const secondPath = (fake.sent[2] as { path: string }).path;
  assert.notEqual(secondPath, firstPath);
  fake.event({ type: 'recordStarted', job: 2, path: secondPath });
  assert.equal((await second).path, secondPath);
});

test('a late recordStopped/recordFailed from an old writer does not reset a new recording', async () => {
  const fake = fakeModule();
  const { recording, ended, errors } = api(fake);
  const start = recording.startRecording('pads');
  const path = (fake.sent[0] as { path: string }).path;
  fake.event({ type: 'recordStarted', job: 1, path });
  await start;
  // Eventos de uma gravação anterior (job 0 / outro caminho) chegam atrasados.
  fake.stopped(7, '/docs/recordings/old.wav');
  fake.event({ type: 'recordFailed', job: 7, path: '/docs/recordings/old.wav', message: 'disk full', durationSecs: 1 });
  fake.event({ type: 'recordStarted', job: 7, path: '/docs/recordings/old.wav' });
  assert.equal(recording.getRecording()?.path, path);
  assert.deepEqual(ended, []);
  assert.deepEqual(errors, []);
});

test('stop with a path only stops that recording', async () => {
  const fake = fakeModule();
  const { recording } = api(fake);
  const start = recording.startRecording('dj');
  const path = (fake.sent[0] as { path: string }).path;
  fake.event({ type: 'recordStarted', job: 1, path });
  await start;
  await assert.rejects(recording.stopRecording('/docs/recordings/other.wav'), /outra/);
  assert.equal(fake.sent.length, 1, 'no recordStop was sent');
  assert.equal(recording.getRecording()?.path, path);
  const stop = recording.stopRecording(path);
  fake.stopped(1, path);
  assert.equal((await stop).path, path);
});

test('a recording that ends on its own (background, WAV limit) is announced once and clears the state', async () => {
  const fake = fakeModule();
  const { recording, ended } = api(fake);
  const start = recording.startRecording('dj');
  const path = (fake.sent[0] as { path: string }).path;
  fake.event({ type: 'recordStarted', job: 1, path });
  await start;
  fake.stopped(1, path, { reason: 'background', durationSecs: 44 });
  assert.equal(recording.getRecording(), null);
  assert.equal(ended.length, 1);
  assert.equal(ended[0].reason, 'background');
  assert.equal(ended[0].label, 'dj');

  const again = recording.startRecording('code');
  const next = (fake.sent[1] as { path: string }).path;
  fake.event({ type: 'recordStarted', job: 2, path: next });
  await again;
  fake.stopped(2, next, { reason: 'limit', limitReached: true });
  assert.equal(ended[1].reason, 'limit');
  if (ended[1].reason === 'limit') assert.equal(ended[1].result.limitReached, true);
});

test('a write failure without a pending stop clears the state and is announced', async () => {
  const fake = fakeModule();
  const { recording, ended, errors } = api(fake);
  const start = recording.startRecording('estudio');
  const path = (fake.sent[0] as { path: string }).path;
  fake.event({ type: 'recordStarted', job: 1, path });
  await start;
  fake.event({ type: 'recordFailed', job: 1, path, message: 'recording failed: disk full', durationSecs: 3, reason: 'error' });
  assert.equal(recording.getRecording(), null);
  assert.equal(ended[0]?.reason, 'failed');
  assert.equal(errors.length, 1);
});

test('a refused start leaves nothing pending and a second start can follow', async () => {
  const fake = fakeModule();
  const { recording } = api(fake);
  fake.setRefuse(true);
  await assert.rejects(recording.startRecording('dj'), /recusou/);
  fake.setRefuse(false);
  const start = recording.startRecording('dj');
  fake.event({ type: 'recordStarted', job: 1, path: (fake.sent[1] as { path: string }).path });
  await start;
  assert.ok(recording.getRecording());
});

test('stop before recordStarted arrives still ends cleanly; double start is refused', async () => {
  const fake = fakeModule();
  const { recording } = api(fake);
  const states: RecordingState[] = [];
  recording.subscribeRecording(state => states.push(state));
  const start = recording.startRecording('instrumentos');
  await assert.rejects(recording.startRecording('instrumentos'), /em curso/);
  const path = (fake.sent[0] as { path: string }).path;
  const stop = recording.stopRecording();
  assert.equal((await start).path, path);
  await assert.rejects(recording.startRecording('instrumentos'), /em curso/);
  fake.event({ type: 'recordStarted', job: 1, path });
  fake.stopped(1, path);
  assert.equal((await stop).path, path);
  await flush();
  assert.equal(recording.getRecording(), null);
  assert.equal(states.at(-1), null);
});
