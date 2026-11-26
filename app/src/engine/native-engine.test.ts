import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeSarauEngine, describeLoadError, transcodedFallbackUrl } from '../../modules/sarau-engine/src/native-engine.ts';
import type { EngineEvent } from '../../modules/sarau-engine/src/commands.ts';
import type { NativeDeckSnapshot, NativeSnapshot, SarauEngineNativeModule } from '../../modules/sarau-engine/src/SarauEngineModule.ts';

function fixture(downloadToCache = async (_url: string, _headers: Record<string, string>, _cacheKey: string): Promise<string> => {
  throw new Error('offline');
}) {
  const events = new Map<string, (payload: unknown) => void>();
  const submitted: string[] = [];
  const commands: unknown[] = [];
  const mod = {
    command(json: string) { commands.push(JSON.parse(json)); return 0; },
    lastError: () => '',
    addListener(name: string, listener: (payload: unknown) => void) {
      events.set(name, listener);
      return { remove: () => events.delete(name) };
    },
    start: async () => ({}),
    stop: async () => {},
    downloadToCache,
    loadDeckFile(_deck: number, path: string) { return submitted.push(path); },
  } as unknown as SarauEngineNativeModule;
  const engine = createNativeSarauEngine(mod, { onError: () => {} });
  const event = (payload: EngineEvent) => events.get('onEngineEvent')?.({ json: JSON.stringify(payload) });
  const loaded = (job: number) => event({
    type: 'deckLoaded', job, deck: 0, durationSecs: 20, sampleRate: 48000, bpm: 120, firstBeatSecs: 0,
  });
  const snapshot = (playing: boolean, extra: Partial<NativeDeckSnapshot> = {}) => events.get('onSnapshot')?.({
    decks: [{
      loaded: true, playing, durationSecs: 20, positionSecs: 2, tempo: 1, effectiveBpm: 120,
      hotCues: Array(8).fill(-1), vu: 0, pfl: false, syncedTo: -1, ended: false, ...extra,
    }],
  } as NativeSnapshot);
  const file = (title: string) => engine.loadTrack(0, { kind: 'file', path: title, meta: { title } });

  return { engine, submitted, commands, event, loaded, snapshot, file };
}

test('retains the current track identity when its replacement is pending or fails', async () => {
  const { engine, file, loaded, snapshot } = fixture();
  file('Faixa original');
  await Promise.resolve();
  loaded(1);
  snapshot(true);

  engine.loadTrack(0, { kind: 'url', url: 'https://example.invalid/audio', cacheKey: 'replacement', meta: { title: 'Faixa nova' } });
  snapshot(true);
  assert.equal(engine.getSnapshot().decks[0]?.title, 'Faixa original');
  assert.equal(engine.getSnapshot().decks[0]?.loadStatus, 'loading');
  await new Promise(resolve => setImmediate(resolve));
  snapshot(true);
  assert.equal(engine.getSnapshot().decks[0]?.title, 'Faixa original');
  assert.equal(engine.getSnapshot().decks[0]?.loadStatus, 'failed');
});

test('commits each completed decode and submits only the latest queued replacement', async () => {
  const { engine, file, loaded, snapshot, submitted } = fixture();
  file('Primeira');
  await Promise.resolve();
  file('Descartada');
  file('Mais recente');
  await Promise.resolve();
  assert.deepEqual(submitted, ['Primeira']);

  loaded(1);
  snapshot(false);
  assert.deepEqual(submitted, ['Primeira', 'Mais recente']);
  assert.equal(engine.getSnapshot().decks[0]?.title, 'Primeira');
  assert.equal(engine.getSnapshot().decks[0]?.loadStatus, 'loading');
  loaded(2);
  snapshot(false);
  assert.equal(engine.getSnapshot().decks[0]?.title, 'Mais recente');
  assert.equal(engine.getSnapshot().decks[0]?.loadStatus, undefined);
});

test('loads the same remote track into two decks through one completed download', async () => {
  let downloads = 0;
  let complete!: (path: string) => void;
  const pending = new Promise<string>(resolve => { complete = resolve; });
  const { engine, submitted } = fixture(() => {
    downloads++;
    return pending;
  });
  const source = { kind: 'url', url: 'https://example.invalid/audio', cacheKey: 'shared', meta: { title: 'Faixa compartilhada' } } as const;
  engine.loadTrack(0, source);
  engine.loadTrack(1, source);
  assert.equal(downloads, 1);
  assert.deepEqual(submitted, []);
  complete('/cache/shared.flac');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(submitted, ['/cache/shared.flac', '/cache/shared.flac']);
});

test('cue routing waits for startup and reports the output route that opened', async () => {
  let startOutput!: (value: { running: boolean; routing: string }) => void;
  const startup = new Promise<{ running: boolean; routing: string }>(resolve => { startOutput = resolve; });
  let applied = false;
  const mod = {
    addListener: () => ({ remove() {} }),
    start: () => startup,
    setCueRouting: async () => {
      applied = true;
      return { running: true, routing: 'splitMono' };
    },
    outputInfo: () => ({ running: true, routing: 'masterOnly' }),
    command: () => 0,
  } as unknown as SarauEngineNativeModule;
  const engine = createNativeSarauEngine(mod, { onError: () => {} });
  const change = engine.setCueRouting('splitMono');
  assert.equal(applied, false);
  startOutput({ running: true, routing: 'masterOnly' });
  assert.deepEqual(await change, { applied: true, routing: 'splitMono' });
});

test('cue routing reports the effective fallback or offline output after refusal', async () => {
  let running = true;
  const mod = {
    addListener: () => ({ remove() {} }),
    start: async () => ({ running: true, routing: 'masterOnly' }),
    setCueRouting: async () => ({ running, routing: 'masterOnly' }),
    outputInfo: () => ({ running, routing: 'masterOnly' }),
    command: () => -5,
    lastError: () => 'unsupported hardware',
  } as unknown as SarauEngineNativeModule;
  const engine = createNativeSarauEngine(mod, { onError: () => {} });
  assert.deepEqual(await engine.setCueRouting('fourChannel'), { applied: false, routing: 'masterOnly' });
  running = false;
  assert.deepEqual(await engine.setCueRouting('fourChannel'), { applied: false, routing: null });
});

const VITROLA = 'https://vitrola.local/rest/download.view?id=s1&u=dj&t=tok&s=salt&v=1.16.1&c=sarau&f=json';

test('builds the OpenSubsonic MP3 320 transcode URL from a download URL', () => {
  assert.equal(transcodedFallbackUrl(VITROLA),
    'https://vitrola.local/rest/stream.view?id=s1&u=dj&t=tok&s=salt&v=1.16.1&c=sarau&f=json&format=mp3&maxBitRate=320');
  assert.equal(transcodedFallbackUrl('https://h/sub/rest/stream?id=9&format=raw&apiKey=k'),
    'https://h/sub/rest/stream?id=9&apiKey=k&format=mp3&maxBitRate=320');
  assert.equal(transcodedFallbackUrl('https://h/rest/stream.view?id=9&format=mp3&maxBitRate=320'), null);
  assert.equal(transcodedFallbackUrl('https://acervo.local/blobs/abc'), null);
});

test('maps engine load errors to a short reason for the deck', () => {
  assert.equal(describeLoadError('unsupported media: core (probe): no suitable format reader found'), 'Formato não suportado');
  assert.equal(describeLoadError('download failed: HTTP 503'), 'Falha no download');
  assert.equal(describeLoadError('no audio track found'), 'Arquivo sem áudio');
});

test('an undecodable Vitrola file is retried once as a server transcode (council #1)', async () => {
  const urls: string[] = [];
  const keys: string[] = [];
  const { engine, submitted, event, snapshot } = fixture(async (url, _headers, cacheKey) => {
    urls.push(url);
    keys.push(cacheKey);
    return `/cache/${cacheKey}`;
  });
  engine.loadTrack(0, { kind: 'url', url: VITROLA, cacheKey: 'vitrola:h:s1', meta: { title: 'A festa do Santo Reis' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(submitted, ['/cache/vitrola:h:s1']);
  event({ type: 'loadFailed', job: 1, target: 'deck', deck: 0, message: 'unsupported media: core (probe): no suitable format reader found' });
  snapshot(false);
  assert.equal(engine.getSnapshot().decks[0]?.loadStatus, 'loading');
  assert.equal(engine.getSnapshot().decks[0]?.pendingTitle, 'A festa do Santo Reis');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(urls[1], transcodedFallbackUrl(VITROLA));
  assert.equal(keys[1], 'vitrola:h:s1#mp3-320');
  assert.deepEqual(submitted, ['/cache/vitrola:h:s1', '/cache/vitrola:h:s1#mp3-320']);
  event({ type: 'deckLoaded', job: 2, deck: 0, durationSecs: 200, sampleRate: 44100, bpm: 0, firstBeatSecs: 0 });
  snapshot(false);
  assert.equal(engine.getSnapshot().decks[0]?.title, 'A festa do Santo Reis');
  assert.equal(engine.getSnapshot().decks[0]?.loadStatus, undefined);
});

test('a failed load keeps the requested title and the reason, and retries only once', async () => {
  const { engine, submitted, event, snapshot } = fixture(async (_url, _headers, cacheKey) => `/cache/${cacheKey}`);
  engine.loadTrack(0, { kind: 'url', url: VITROLA, cacheKey: 'k', meta: { title: 'Opus raro' } });
  await new Promise(resolve => setImmediate(resolve));
  const unsupported = 'unsupported media: core (probe): no suitable format reader found';
  event({ type: 'loadFailed', job: 1, target: 'deck', deck: 0, message: unsupported });
  await new Promise(resolve => setImmediate(resolve));
  event({ type: 'loadFailed', job: 2, target: 'deck', deck: 0, message: unsupported });
  await new Promise(resolve => setImmediate(resolve));
  snapshot(false);
  assert.equal(submitted.length, 2);
  const deck = engine.getSnapshot().decks[0];
  assert.equal(deck?.loadStatus, 'failed');
  assert.equal(deck?.pendingTitle, 'Opus raro');
  assert.equal(deck?.loadError, 'Formato não suportado');

  // Local files have no transcode: they fail right away with the reason.
  engine.loadTrack(0, { kind: 'file', path: '/x.opus', meta: { title: 'Local' } });
  await Promise.resolve();
  event({ type: 'loadFailed', job: 3, target: 'deck', deck: 0, message: unsupported });
  snapshot(false);
  assert.equal(engine.getSnapshot().decks[0]?.pendingTitle, 'Local');
  assert.equal(engine.getSnapshot().decks[0]?.loadError, 'Formato não suportado');
});

test('reports SYNC and end-of-track state and sends the pitch range with sync', () => {
  const { engine, commands, snapshot } = fixture();
  snapshot(false, { syncedTo: 1, ended: true });
  assert.equal(engine.getSnapshot().decks[0]?.synced, true);
  assert.equal(engine.getSnapshot().decks[0]?.ended, true);
  snapshot(true);
  assert.equal(engine.getSnapshot().decks[0]?.synced, false);
  assert.equal(engine.getSnapshot().decks[0]?.ended, false);
  engine.sync(1, 0.08);
  engine.sync(0);
  assert.deepEqual(commands, [{ type: 'sync', deck: 1, maxRange: 0.08 }, { type: 'sync', deck: 0 }]);
});
