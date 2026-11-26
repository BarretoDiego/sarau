import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeSarauEngine } from '../../modules/sarau-engine/src/native-engine.ts';
import type { EngineEvent } from '../../modules/sarau-engine/src/commands.ts';
import type { NativeSnapshot, SarauEngineNativeModule } from '../../modules/sarau-engine/src/SarauEngineModule.ts';

function fixture(downloadToCache = async (_url: string, _headers: Record<string, string>, _cacheKey: string): Promise<string> => {
  throw new Error('offline');
}) {
  const events = new Map<string, (payload: unknown) => void>();
  const submitted: string[] = [];
  const mod = {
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
  const snapshot = (playing: boolean) => events.get('onSnapshot')?.({
    decks: [{
      loaded: true, playing, durationSecs: 20, positionSecs: 2, tempo: 1, effectiveBpm: 120,
      hotCues: Array(8).fill(-1), vu: 0, pfl: false,
    }],
  } as NativeSnapshot);
  const file = (title: string) => engine.loadTrack(0, { kind: 'file', path: title, meta: { title } });

  return { engine, submitted, event, loaded, snapshot, file };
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
