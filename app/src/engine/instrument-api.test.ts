import assert from 'node:assert/strict';
import test from 'node:test';
import { DemoEngine } from './demo-engine.ts';
import { createNativeInstrumentApi, zonesCommand, type InstrumentNativeModule } from './instrument-api.ts';
import type { InstrumentZone, PreviewState, TrackSource } from './types.ts';

const zone = (over: Partial<InstrumentZone> = {}): InstrumentZone => ({
  path: '/cache/a.flac', lokey: 36, hikey: 38, rootKey: 37, lovel: 1, hivel: 127, tuneCents: 0, gainDb: 0, ...over,
});

function fakeModule(download: (url: string, headers: Record<string, string>, key: string) => Promise<string> = async (_u, _h, key) => `/cache/${key}`) {
  const sent: Record<string, unknown>[] = [];
  const listeners = new Set<(payload: { json: string }) => void>();
  let job = 0;
  let reply: (command: Record<string, unknown>) => number = () => ++job;
  const mod = {
    command(json: string) { const command = JSON.parse(json); sent.push(command); return reply(command); },
    lastError: () => 'unknown command',
    downloadToCache: download,
    addListener(_name: string, fn: (payload: { json: string }) => void) { listeners.add(fn); return { remove() { listeners.delete(fn); } }; },
  } as unknown as InstrumentNativeModule;
  const event = (payload: Record<string, unknown>) => listeners.forEach(fn => fn({ json: JSON.stringify(payload) }));
  return { mod, sent, event, setReply(fn: (command: Record<string, unknown>) => number) { reply = fn; } };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

test('zone mapping clamps ranges and drops zones without a file', () => {
  const command = zonesCommand('piano', [
    zone({ lokey: -4, hikey: 200, rootKey: 60.4, lovel: 0, hivel: 300, gainDb: 99, tuneCents: Number.NaN }),
    zone({ path: '' }),
    zone({ lokey: 70, hikey: 60, lovel: 90, hivel: 10 }),
  ]);
  assert.equal(command.type, 'loadInstrumentZones');
  if (command.type !== 'loadInstrumentZones') return;
  assert.equal(command.voice, 'piano');
  assert.deepEqual(command.zones, [
    { path: '/cache/a.flac', lokey: 0, hikey: 127, rootKey: 60, lovel: 1, hivel: 127, tuneCents: 0, gainDb: 24 },
    { path: '/cache/a.flac', lokey: 70, hikey: 70, rootKey: 37, lovel: 90, hivel: 90, tuneCents: 0, gainDb: 0 },
  ]);
});

test('native loadInstrumentZones resolves on instrumentVoiceReady for its job', async () => {
  const { mod, sent, event } = fakeModule();
  const api = createNativeInstrumentApi(mod, () => {});
  const loading = api.loadInstrumentZones('steel', [zone()]);
  assert.deepEqual(sent[0], { type: 'loadInstrumentZones', voice: 'steel', zones: [zone()] });
  event({ type: 'instrumentVoiceReady', job: 99, voice: 'steel', zones: 1 });
  event({ type: 'instrumentVoiceReady', job: 1, voice: 'steel', zones: 1 });
  assert.deepEqual(await loading, { zones: 1 });
  api.resetInstrumentVoice('steel');
  assert.deepEqual(sent[1], { type: 'resetInstrumentVoice', voice: 'steel' });
  api.dispose();
});

test('native loadInstrumentZones rejects on failure and on a refused command', async () => {
  const { mod, event, setReply } = fakeModule();
  const api = createNativeInstrumentApi(mod, () => {});
  const failing = api.loadInstrumentZones('drums', [zone()]);
  event({ type: 'instrumentVoiceFailed', job: 1, voice: 'drums', message: 'decode error' });
  await assert.rejects(failing, /decode error/);
  setReply(() => -3);
  await assert.rejects(api.loadInstrumentZones('drums', [zone()]), /recusou/);
  await assert.rejects(api.loadInstrumentZones('drums', []), /zonas/);
  api.dispose();
});

test('native preview downloads url sources to the cache, then plays and ends', async () => {
  const downloads: string[] = [];
  const { mod, sent, event } = fakeModule(async (url, headers, key) => { downloads.push(`${url}|${headers.Authorization}|${key}`); return `/cache/${key}.flac`; });
  const api = createNativeInstrumentApi(mod, () => {});
  const states: PreviewState[] = [];
  api.subscribePreview(state => states.push(state));
  const source: TrackSource = { kind: 'url', url: 'https://acervo/x', headers: { Authorization: 'Bearer t' }, cacheKey: 'acervo:1', meta: { title: 'X' } };
  api.previewPlay(source, { maxSecs: 5 });
  assert.deepEqual(api.getPreview(), { key: 'acervo:1', loading: true });
  await flush();
  assert.deepEqual(downloads, ['https://acervo/x|Bearer t|acervo:1']);
  assert.deepEqual(sent.at(-1), { type: 'previewPlay', path: '/cache/acervo:1.flac', startSecs: 0, maxSecs: 5 });
  event({ type: 'previewStarted' });
  assert.deepEqual(api.getPreview(), { key: 'acervo:1', loading: false });
  event({ type: 'previewEnded' });
  assert.equal(api.getPreview(), null);
  assert.deepEqual(states, [{ key: 'acervo:1', loading: true }, { key: 'acervo:1', loading: false }, null]);
  api.dispose();
});

test('a new preview supersedes the previous one and stop clears it', async () => {
  const { mod, sent, event } = fakeModule();
  const api = createNativeInstrumentApi(mod, () => {});
  const file = (path: string): TrackSource => ({ kind: 'file', path, meta: { title: path } });
  api.previewPlay(file('/a.wav'));
  await flush();
  api.previewPlay(file('/b.wav'));
  await flush();
  event({ type: 'previewStarted', job: 1 });
  assert.equal(api.getPreview()?.loading, true, 'start of the old job does not count');
  event({ type: 'previewEnded', job: 1 });
  assert.equal(api.getPreview()?.key, '/b.wav', 'end of the cut preview keeps the current one');
  event({ type: 'previewStarted', job: 2 });
  assert.deepEqual(api.getPreview(), { key: '/b.wav', loading: false });
  api.previewStop();
  assert.equal(api.getPreview(), null);
  assert.deepEqual(sent.at(-1), { type: 'previewStop' });
  api.dispose();
});

test('demo engine simulates instrument loads and previews', async () => {
  const engine = new DemoEngine({ intervalMs: 0, instrumentLoadMs: 0 });
  assert.deepEqual(await engine.loadInstrumentZones('piano', [zone(), zone({ lokey: 39, hikey: 41, rootKey: 40 })]), { zones: 2 });
  assert.equal(engine.getInstrumentVoice('piano')?.length, 2);
  engine.resetInstrumentVoice('piano');
  assert.equal(engine.getInstrumentVoice('piano'), null);
  await assert.rejects(engine.loadInstrumentZones('piano', []));

  engine.previewPlay({ kind: 'demo', id: 'kick', meta: { title: 'Kick', durationSecs: 0.5 } }, { maxSecs: 10 });
  assert.deepEqual(engine.getSnapshot().previewing, { key: 'demo:kick', loading: false });
  engine.tick(0.2);
  assert.ok(engine.getSnapshot().masterVu > 0);
  engine.tick(0.2);
  engine.tick(0.2);
  assert.equal(engine.getSnapshot().previewing, null, 'ends with the sample');

  engine.previewPlay({ kind: 'demo', id: 'loop', meta: { title: 'Loop', durationSecs: 60 } }, { maxSecs: 0.3 });
  engine.previewStop();
  assert.equal(engine.getPreview(), null);
  engine.dispose();
});

test('voice params on Acervo zones send only the user offsets and only reach the engine when changed', async () => {
  const { mod, sent, event } = fakeModule();
  const api = createNativeInstrumentApi(mod, () => {});
  api.setInstrumentVoiceParams('piano', { volume: 1, attackMs: null, releaseMs: null });
  assert.equal(sent.length, 0, 'neutral tweak is a no-op');
  const loading = api.loadInstrumentZones('piano', [
    zone({ lokey: 36, hikey: 59, rootKey: 48, hivel: 127, gainDb: -6 }),
    zone({ path: '/cache/soft.flac', lokey: 36, hikey: 59, rootKey: 48, hivel: 64 }),
    zone({ path: '/cache/high.flac', lokey: 72, hikey: 83, rootKey: 76, tuneCents: 50, loopMode: 'one_shot' }),
  ]);
  event({ type: 'instrumentVoiceReady', job: 1, voice: 'piano', zones: 3 });
  await loading;
  api.setInstrumentVoiceParams('piano', { volume: 0.5, attackMs: 20, releaseMs: null });
  const pads = sent.filter(c => c.type === 'setPadParams') as { pad: number; params: { gain: number; pitchSemitones: number; attackMs: number; releaseMs: number; mode: string } }[];
  assert.equal(pads.length, 48);
  assert.equal(pads[0].pad, 144);
  // The engine already put note − rootKey + tune and gainDb into each sample: the pad gets only the user's part.
  assert.equal(pads[0].params.pitchSemitones, 0, 'no second root/tune shift');
  assert.equal(pads[0].params.gain, 0.5, 'gainDb is not applied twice');
  assert.equal(pads[0].params.attackMs, 20);
  assert.equal(pads[0].params.releaseMs, 300, 'keeps the engine plan release of the sampled piano');
  assert.equal(pads[0].params.mode, 'gate');
  // Note 66 borrows the nearest root (76), whose zone is one_shot: the tweak keeps the plan's mode.
  assert.equal(pads[30].params.pitchSemitones, 0);
  assert.equal(pads[30].params.mode, 'oneShot', 'one_shot zones stay one-shot');
  api.setInstrumentVoiceParams('piano', { volume: 1, attackMs: null, releaseMs: null });
  assert.equal(sent.filter(c => c.type === 'setPadParams').length, 96, 'returning to neutral restores the base params once');
  const restored = sent.filter(c => c.type === 'setPadParams').slice(48) as typeof pads;
  assert.deepEqual(restored[0].params, { gain: 1, pitchSemitones: 0, pan: 0, chokeGroup: 0, mode: 'gate', attackMs: 1, releaseMs: 300 });
  api.setInstrumentVoiceParams('piano', { volume: 1, attackMs: null, releaseMs: null });
  assert.equal(sent.filter(c => c.type === 'setPadParams').length, 96);
  api.dispose();
});

test('drum piece tweaks keep the synthesised hat choke and pan', () => {
  const { mod, sent } = fakeModule();
  const api = createNativeInstrumentApi(mod, () => {});
  const pieces = Array.from({ length: 8 }, (_, i) => ({ volume: i === 1 ? 0.5 : 1, tuneSemitones: i === 1 ? -2 : 0 }));
  api.setInstrumentVoiceParams('drums', { volume: 1, attackMs: null, releaseMs: null, pieces });
  const pads = sent.filter(c => c.type === 'setPadParams') as { pad: number; params: { gain: number; pitchSemitones: number; chokeGroup: number; pan: number } }[];
  assert.deepEqual(pads.map(p => p.pad), [128, 129, 130, 131, 132, 133, 134, 135]);
  assert.equal(pads[1].params.gain, 0.72 * 0.5);
  assert.equal(pads[1].params.pitchSemitones, -2);
  assert.equal(pads[2].params.chokeGroup, 250);
  assert.equal(pads[4].params.pan, -0.26);
  api.dispose();
});

test('sampled drum tweaks find the piece zone by `piece`, not the GM note, and send only offsets', async () => {
  const { voicePadParams } = await import('./instrument-params.ts');
  // MuldjordKit-like: the snare lives on 50 (GM rack tom) and the kick on 48.
  const zones = [
    zone({ path: '/k.flac', lokey: 48, hikey: 48, rootKey: 48, gainDb: -6, piece: 'kick' }),
    zone({ path: '/s.flac', lokey: 50, hikey: 50, rootKey: 50, tuneCents: 30, gainDb: 3, piece: 'snare' }),
  ];
  const pieces = Array.from({ length: 8 }, (_, i) => ({ volume: i === 1 ? 0.5 : 1, tuneSemitones: i === 1 ? 2 : 0 }));
  const pads = voicePadParams('drums', zones, { volume: 0.8, attackMs: null, releaseMs: null, pieces });
  assert.deepEqual(pads[0].params, { gain: 0.8, pitchSemitones: 0, pan: 0, chokeGroup: 0, mode: 'oneShot', attackMs: 0.2, releaseMs: 40 });
  assert.deepEqual(pads[1].params, { gain: 0.8 * 0.5, pitchSemitones: 2, pan: 0, chokeGroup: 0, mode: 'oneShot', attackMs: 0.2, releaseMs: 40 });
  // Rack tom (GM 45/48/50) has no zone of its own: still the synthesised pad.
  assert.deepEqual(pads[5].params, { gain: 0.72 * 0.8, pitchSemitones: 0, pan: 0.22, chokeGroup: 0, mode: 'oneShot', attackMs: 0.6, releaseMs: 40 });
});

const FIXTURES = new URL('../../../engine/crates/ssa-ffi/tests/fixtures/zone-selection/', import.meta.url);
const readFixture = async (name: string) => {
  const { readFile } = await import('node:fs/promises');
  return JSON.parse(await readFile(new URL(name, FIXTURES), 'utf8'));
};

test('sound tweak on an Acervo voice sends the setPadParams of the shared fixture (engine renders it)', async () => {
  const { voicePadParams } = await import('./instrument-params.ts');
  const fixture = await readFixture('tweak-offsets.json');
  const pads = voicePadParams(fixture.voice, [{ path: '/z.wav', ...fixture.zone }], fixture.tweak);
  const pad = pads.find(p => p.pad === fixture.pad);
  assert.ok(pad);
  assert.deepEqual(pad.params, fixture.setPadParams);
});

test('base attack/release of sampled pads match the engine plan (shared fixture)', async () => {
  const { voicePadParams, NEUTRAL_TWEAK } = await import('./instrument-params.ts');
  const fixture = await readFixture('sampled-params.json');
  for (const [voice, want] of Object.entries(fixture.voices) as [Parameters<typeof voicePadParams>[0], { attackMs: number; releaseMs: number }][]) {
    const z = zone({ lokey: 0, hikey: 127, rootKey: 60, piece: voice === 'drums' ? 'kick' : null });
    const [first] = voicePadParams(voice, [z], NEUTRAL_TWEAK);
    assert.deepEqual({ attackMs: first.params.attackMs, releaseMs: first.params.releaseMs }, want, voice);
  }
});

test('recording: native start/stop resolve on engine events, names the file, and reaches the snapshot', async () => {
  const { createNativeRecordingApi } = await import('./recording-api.ts');
  const { withInstrumentApi } = await import('./instrument-api.ts');
  const { mod, sent, event } = fakeModule();
  const recording = createNativeRecordingApi(mod, { recordingsDir: () => '/docs/recordings/', now: () => new Date(2026, 10, 26, 9, 5, 7), onError: () => {} });
  const starting = recording.startRecording('Instrumentos');
  assert.deepEqual(sent.at(-1), { type: 'recordStart', path: '/docs/recordings/sarau-instrumentos-20261126-090507-000.wav', format: 'wav' });
  await assert.rejects(recording.startRecording(), /em curso/);
  event({ type: 'recordStarted', path: '/docs/recordings/sarau-instrumentos-20261126-090507-000.wav' });
  assert.deepEqual(await starting, { path: '/docs/recordings/sarau-instrumentos-20261126-090507-000.wav' });
  assert.equal(recording.getRecording()?.path, '/docs/recordings/sarau-instrumentos-20261126-090507-000.wav');

  const base = new DemoEngine({ intervalMs: 0 });
  const engine = withInstrumentApi(base, createNativeInstrumentApi(mod, () => {}), recording);
  assert.equal(engine.getSnapshot().recording?.path, '/docs/recordings/sarau-instrumentos-20261126-090507-000.wav');

  const stopping = engine.stopRecording();
  assert.deepEqual(sent.at(-1), { type: 'recordStop' });
  event({ type: 'recordStopped', path: '/docs/recordings/sarau-instrumentos-20261126-090507-000.wav', durationSecs: 3.5, bytes: 1000 });
  assert.deepEqual(await stopping, { path: '/docs/recordings/sarau-instrumentos-20261126-090507-000.wav', durationSecs: 3.5, bytes: 1000, overruns: 0, limitReached: false });
  assert.equal(engine.getSnapshot().recording, null);
  await assert.rejects(engine.stopRecording(), /Nenhuma/);

  const failing = recording.startRecording();
  event({ type: 'recordFailed', message: 'disk full' });
  await assert.rejects(failing, /disk full/);
  engine.dispose();
});

test('recording: demo engine simulates a take', async () => {
  let now = Date.UTC(2026, 0, 2, 3, 4, 5);
  const engine = new DemoEngine({ intervalMs: 0, now: () => now });
  const { path } = await engine.startRecording('dj');
  assert.match(path, /^demo:\/\/recordings\/sarau-dj-\d{8}-\d{6}-\d{3}\.wav$/);
  assert.equal(engine.getSnapshot().recording?.path, path);
  now += 2500;
  const result = await engine.stopRecording();
  assert.equal(result.path, path);
  assert.equal(result.durationSecs, 2.5);
  assert.equal(engine.getSnapshot().recording, null);
  engine.dispose();
});
