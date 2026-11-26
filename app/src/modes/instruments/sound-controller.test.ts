import assert from 'node:assert/strict';
import test from 'node:test';
import { DemoEngine } from '../../engine/demo-engine.ts';
import { InstrumentCache } from '../../library/instrument-cache.ts';
import { DEMO_ACERVO_INSTRUMENTS, demoInstrumentClient } from './demo-instruments.ts';
import { chordSet, degreeLabel, arpeggioSteps, chordLabel, stringVoicing } from './melodic-theory.ts';
import { defaultPrefs, parsePrefs, soundOptions, stringVoiceFor, voicesToReset } from './sound-catalog.ts';
import { SoundController, previewZone } from './sound-controller.ts';

function memoryStore(initial: string | null = null) {
  let value = initial;
  return { load: async () => value, save: async (next: string) => { value = next; }, get: () => value };
}

function setup(prefsRaw: string | null = null) {
  const engine = new DemoEngine({ intervalMs: 0, instrumentLoadMs: 0 });
  const downloads: string[] = [];
  const cacheStore = memoryStore();
  const cache = new InstrumentCache({
    client: demoInstrumentClient,
    download: async (_url, _headers, key) => { downloads.push(key); return `/cache/${key}`; },
    store: cacheStore,
  });
  const prefsStore = memoryStore(prefsRaw);
  const pads: string[] = [];
  const realLoadPad = engine.loadPad.bind(engine);
  engine.loadPad = (bank, pad, source, region, done) => { pads.push(`${bank}:${pad}:${source.kind === 'file' ? source.path : ''}`); realLoadPad(bank, pad, source, region, done); };
  const controller = new SoundController({
    engine, cache, client: demoInstrumentClient, access: 'demo', prefsStore, catalogStore: memoryStore(),
    resolveLocal: async source => source.kind === 'file' ? source.path : source.kind === 'demo' ? `demo:${source.id}` : null,
    settleMs: 0,
  });
  return { engine, controller, downloads, prefsStore, pads, cache };
}

const option = (slot: 'keys' | 'strings' | 'drums', name: string) => {
  const found = soundOptions(slot, DEMO_ACERVO_INSTRUMENTS).find(o => o.kind === 'acervo' && o.instrument.name === name);
  assert.ok(found, name);
  return found;
};

test('selecting an Acervo piano downloads, loads zones into the piano voice and persists', async () => {
  const { engine, controller, downloads, prefsStore } = setup();
  await controller.init();
  await controller.select('keys', option('keys', 'Piano'));
  assert.ok(downloads.length > 0);
  assert.equal(engine.getInstrumentVoice('piano')?.length, 25, 'only the zones played in 36–83 at velocity 100');
  const state = controller.getState();
  // A escolha guarda o nome amigável (o do arquivo fica só nos Créditos).
  assert.deepEqual(state.prefs.choices.keys, { source: 'acervo', voice: 'piano', itemId: 'demo-piano', name: 'Piano (Meta Open Sound)' });
  assert.equal(state.items['demo-piano'].state, 'ready');
  assert.equal(state.jobs.keys, null);
  await controller.flush();
  assert.equal(parsePrefs(prefsStore.get()).choices.keys.source, 'acervo');

  await controller.select('keys', soundOptions('keys', [])[0]);
  assert.equal(engine.getInstrumentVoice('piano'), null, 'back to the synthesised piano');
  assert.equal(controller.getState().prefs.choices.keys.source, 'synth');
});

test('saved choices are restored in a new session without new downloads', async () => {
  const first = setup();
  await first.controller.init();
  await first.controller.select('strings', option('strings', 'Violão Aço'));
  await first.controller.flush();
  await first.cache.flush();
  const raw = first.prefsStore.get();

  const second = setup(raw);
  // Share the downloaded cache index: the second cache reads the same blobs again.
  const cache = first.cache;
  const controller = new SoundController({
    engine: second.engine, cache, client: demoInstrumentClient, access: 'demo', prefsStore: second.prefsStore, catalogStore: memoryStore(),
    resolveLocal: async () => null, settleMs: 0,
  });
  await controller.init();
  assert.equal(controller.getState().items['demo-steel']?.state, 'ready');
  const before = first.downloads.length;
  await controller.applySaved();
  assert.equal(first.downloads.length, before, 'no downloads the second time');
  // 15 key ranges × the layer holding velocity 100 (notes 36–39 borrow the loud layer of 40–42, like the engine).
  assert.equal(second.engine.getInstrumentVoice('steel')?.length, 15);
});

test('a strings choice moves voices and resets the previous Acervo voice', async () => {
  const { engine, controller } = setup();
  await controller.init();
  await controller.select('strings', option('strings', 'Harpa'));
  assert.equal(controller.getState().prefs.choices.strings.voice, 'nylon');
  assert.ok(engine.getInstrumentVoice('nylon'));
  await controller.select('strings', option('strings', 'Baixo Yamaha Dedilhado'));
  assert.equal(controller.getState().prefs.choices.strings.voice, 'bass');
  assert.equal(engine.getInstrumentVoice('nylon'), null, 'harp left the nylon voice');
  assert.ok(engine.getInstrumentVoice('bass'));
  assert.deepEqual(voicesToReset('strings', { source: 'synth', voice: 'nylon' }, { source: 'synth', voice: 'steel' }), []);
});

test('a failed download keeps the current sound and allows a retry', async () => {
  const engine = new DemoEngine({ intervalMs: 0, instrumentLoadMs: 0 });
  let fail = true;
  const cache = new InstrumentCache({
    client: demoInstrumentClient,
    download: async (_u, _h, key) => { if (fail) throw new Error('download failed: HTTP 503'); return `/c/${key}`; },
    store: memoryStore(),
  });
  const controller = new SoundController({ engine, cache, client: demoInstrumentClient, access: 'demo', prefsStore: memoryStore(), catalogStore: memoryStore(), resolveLocal: async () => null, settleMs: 0 });
  await controller.init();
  await controller.select('drums', option('drums', 'MuldjordKit'));
  assert.equal(controller.getState().items['demo-muldjord'].state, 'error');
  assert.equal(controller.getState().prefs.choices.drums.source, 'synth');
  assert.equal(engine.getInstrumentVoice('drums'), null);
  fail = false;
  await controller.select('drums', option('drums', 'MuldjordKit'));
  assert.equal(controller.getState().prefs.choices.drums.source, 'acervo');
});

/** Cache cujos downloads só terminam quando o teste libera (`release`). */
function gatedSetup() {
  const engine = new DemoEngine({ intervalMs: 0, instrumentLoadMs: 0 });
  const gates: (() => void)[] = [];
  const cache = new InstrumentCache({
    client: demoInstrumentClient,
    download: (_u, _h, key) => new Promise(resolve => { gates.push(() => resolve(`/c/${key}`)); }),
    store: memoryStore(),
    concurrency: 2,
  });
  const controller = new SoundController({ engine, cache, client: demoInstrumentClient, access: 'demo', prefsStore: memoryStore(), catalogStore: memoryStore(), resolveLocal: async () => null, settleMs: 0 });
  const release = () => gates.splice(0).forEach(open => open());
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  return { engine, controller, release, tick, gates };
}

test('cancel during a download leaves the card idle even if an in-flight blob finishes later', async () => {
  const { controller, release, tick, gates } = gatedSetup();
  await controller.init();
  const install = controller.select('keys', option('keys', 'Piano'));
  while (!gates.length) await tick();
  assert.equal(controller.getState().items['demo-piano'].state, 'downloading');
  controller.cancel('keys');
  // One in-flight blob finishes right away, the other only after the card could have gone idle.
  gates.shift()!();
  for (let i = 0; i < 5; i++) await tick();
  release();
  await install;
  for (let i = 0; i < 5; i++) await tick();
  assert.equal(controller.getState().jobs.keys, null);
  assert.equal(controller.getState().items['demo-piano'].state, 'idle', 'not stuck in "baixando"');
  assert.equal(controller.getState().prefs.choices.keys.source, 'synth');
});

test('switching A→B on the same slot keeps B\'s job and progress visible', async () => {
  const { controller, engine, release, tick, gates } = gatedSetup();
  await controller.init();
  const first = controller.select('keys', option('keys', 'Piano'));
  while (!gates.length) await tick();
  const second = controller.select('keys', option('keys', 'Sax Tenor'));
  // A's in-flight downloads finish after the switch; A then rejects as cancelled.
  release();
  await first;
  await tick();
  const job = controller.getState().jobs.keys;
  assert.equal(job?.optionId, 'acervo:demo-sax', 'A\'s cancel must not clear B\'s job');
  assert.equal(controller.getState().items['demo-sax'].state, 'downloading');
  assert.notEqual(controller.getState().items['demo-piano'].state, 'downloading');
  while (controller.getState().jobs.keys?.phase === 'download') {
    release();
    await tick();
  }
  await second;
  assert.equal(controller.getState().prefs.choices.keys.itemId, 'demo-sax');
  assert.ok(engine.getInstrumentVoice('piano'));
});

test('the stored and the refreshed catalog hand instrument fingerprints to the cache', async () => {
  const engine = new DemoEngine({ intervalMs: 0, instrumentLoadMs: 0 });
  const seen: string[] = [];
  class SpyCache extends InstrumentCache {
    override observeCatalog(instruments: Parameters<InstrumentCache['observeCatalog']>[0]) {
      instruments.forEach(i => seen.push(`${i.itemId}:${i.fingerprint}`));
      super.observeCatalog(instruments);
    }
  }
  const cache = new SpyCache({ client: demoInstrumentClient, download: async (_u, _h, key) => `/c/${key}`, store: memoryStore() });
  const piano = { ...DEMO_ACERVO_INSTRUMENTS[0], fingerprint: 'f1' };
  const client = { ...demoInstrumentClient, listInstruments: async () => [{ ...piano, fingerprint: 'f2' }] };
  const controller = new SoundController({
    engine, cache, client, access: 'paired', prefsStore: memoryStore(), catalogStore: memoryStore(JSON.stringify([piano])),
    resolveLocal: async () => null, settleMs: 0,
  });
  await controller.init();
  await controller.refreshCatalog();
  assert.deepEqual(seen, ['demo-piano:f1', 'demo-piano:f2']);
});

test('custom drum pieces persist, survive a kit change and can be restored', async () => {
  const { controller, pads, engine } = setup();
  await controller.init();
  assert.equal(await controller.assignDrumPiece(1, { kind: 'demo', id: 'snare-909', meta: { title: 'Caixa 909' } }, 'Caixa 909'), true);
  assert.deepEqual(controller.getState().prefs.drumPieces[1], { title: 'Caixa 909', path: 'demo:snare-909' });
  assert.ok(pads.includes('8:1:demo:snare-909'));
  pads.length = 0;
  await controller.select('drums', option('drums', 'MuldjordKit'));
  assert.ok(pads.includes('8:1:demo:snare-909'), 'the custom snare is reloaded over the new kit');
  await controller.resetDrumPiece(1);
  assert.equal(controller.getState().prefs.drumPieces[1], undefined);
  assert.ok(engine.getInstrumentVoice('drums'), 'the Acervo kit is installed again after the reset');
});

test('tweaks persist and reach the engine voice of the slot', async () => {
  const { controller, engine } = setup();
  await controller.init();
  controller.setTweak('keys', { volume: 0.7, attackMs: 30, releaseMs: 600 });
  assert.deepEqual(engine.getVoiceTweak('piano'), { volume: 0.7, attackMs: 30, releaseMs: 600 });
  const parsed = parsePrefs(JSON.stringify(controller.getState().prefs));
  assert.deepEqual(parsed.tweaks.keys, { volume: 0.7, attackMs: 30, releaseMs: 600 });
});

test('preview plays a middle zone of the instrument and toggles off', async () => {
  const { controller, engine } = setup();
  await controller.init();
  const piano = option('keys', 'Piano');
  await controller.preview(piano);
  assert.equal(controller.getState().previewing, 'acervo:demo-piano');
  assert.match(engine.getPreview()?.key ?? '', /^acervo-blob:demo-piano-(59|60)-1$/);
  await controller.preview(piano);
  assert.equal(controller.getState().previewing, null);
  assert.equal(engine.getPreview(), null);
  const zone = previewZone([
    { itemId: 'a', sha256: 'a', bytes: 1, container: 'flac', lokey: 36, hikey: 36, rootKey: 36, lovel: 1, hivel: 127, tuneCents: 0, gainDb: 0, seqPosition: 1, seqLength: 1, randLo: 0, randHi: 1, loopMode: 'no_loop' as const, loopStart: null, loopEnd: null, piece: null },
    { itemId: 'b', sha256: 'b', bytes: 1, container: 'flac', lokey: 38, hikey: 38, rootKey: 38, lovel: 1, hivel: 127, tuneCents: 0, gainDb: 0, seqPosition: 1, seqLength: 1, randLo: 0, randHi: 1, loopMode: 'no_loop' as const, loopStart: null, loopEnd: null, piece: null },
  ], true);
  assert.equal(zone?.sha256, 'b', 'drums preview the snare');
});

test('persisted prefs reject invalid data', () => {
  assert.deepEqual(parsePrefs('nonsense'), defaultPrefs());
  const parsed = parsePrefs(JSON.stringify({ version: 1, choices: { keys: { source: 'acervo', voice: 'bass', itemId: 'x' }, strings: { source: 'acervo', voice: 'steel', itemId: 'y', name: 'Aço' } }, drumPieces: { 9: { path: '/x' }, 2: { path: '/hat.wav', title: 'Hat' } } }));
  assert.deepEqual(parsed.choices.keys, { source: 'synth', voice: 'piano' }, 'keys only uses the piano voice');
  assert.deepEqual(parsed.choices.strings, { source: 'acervo', voice: 'steel', itemId: 'y', name: 'Aço' });
  assert.deepEqual(parsed.drumPieces, { 2: { path: '/hat.wav', title: 'Hat' } });
  assert.equal(parsed.tweaks.drums.pieces?.length, 8);
});

test('Acervo string instruments map to a playable voice', () => {
  assert.equal(stringVoiceFor({ name: 'Violão Aço', family: 'strings' }), 'steel');
  assert.equal(stringVoiceFor({ name: 'Violão Nylon', family: 'strings' }), 'nylon');
  assert.equal(stringVoiceFor({ name: 'Guitarra Elétrica Clean', family: 'strings' }), 'electric');
  assert.equal(stringVoiceFor({ name: 'Baixo Yamaha Palheta', family: 'bass' }), 'bass');
  assert.equal(stringVoiceFor({ name: 'Harpa', family: 'strings' }), 'nylon');
  assert.equal(stringVoiceFor({ name: 'Violino Solo', family: 'strings' }), 'strings');
});

test('chord set per key and mode, with custom chords per position', () => {
  const cMajor = chordSet(0, 'major');
  assert.deepEqual(cMajor.map(chord => chordLabel(chord)), ['Dó', 'Rém', 'Mim', 'Fá', 'Sol', 'Lám', 'Si°', 'Sol7']);
  assert.deepEqual(cMajor.slice(0, 7).map((chord, degree) => degreeLabel(degree, chord)), ['I', 'ii', 'iii', 'IV', 'V', 'vi', 'vii°']);
  const aMinor = chordSet(9, 'minor');
  assert.deepEqual(aMinor.slice(0, 7).map(chord => chordLabel(chord)), ['Lám', 'Si°', 'Dó', 'Rém', 'Mim', 'Fá', 'Sol']);
  const custom = chordSet(7, 'major', { 1: { root: 9, quality: 'minor7' }, 7: { root: 0, quality: 'sus4' } });
  assert.equal(chordLabel(custom[1]), 'Lám7');
  assert.equal(chordLabel(custom[7]), 'Dósus4');
  assert.equal(chordLabel(custom[0]), 'Sol');
  assert.deepEqual(stringVoicing('nylon', { root: 0, quality: 'sus4' }).map(n => n % 12).filter((v, i, a) => a.indexOf(v) === i).sort(), [0, 5, 7]);
});

test('arpeggiator patterns', () => {
  assert.deepEqual(arpeggioSteps([64, 60, 67], 'up'), [60, 64, 67]);
  assert.deepEqual(arpeggioSteps([60, 64, 67], 'down'), [67, 64, 60]);
  assert.deepEqual(arpeggioSteps([60, 64, 67], 'upDown'), [60, 64, 67, 64]);
  assert.deepEqual(arpeggioSteps([60, 64, 67], 'up', 2), [60, 64, 67, 72, 76, 79]);
  assert.deepEqual(arpeggioSteps([76, 79, 83], 'up', 2), [76, 79, 83], 'stays inside the kit range');
});

test('a choice saved with the raw file name is shown with the friendly name once the catalog is known', async () => {
  const prefs = defaultPrefs();
  prefs.choices.keys = { source: 'acervo', voice: 'piano', itemId: 'demo-piano', name: 'meta-piano' };
  const { controller } = setup(JSON.stringify(prefs));
  await controller.init();
  await controller.refreshCatalog();
  assert.equal(controller.getState().prefs.choices.keys.source === 'acervo' && controller.getState().prefs.choices.keys.name, 'Piano (Meta Open Sound)');
});
