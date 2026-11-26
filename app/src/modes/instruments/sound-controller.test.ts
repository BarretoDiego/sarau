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
  assert.deepEqual(state.prefs.choices.keys, { source: 'acervo', voice: 'piano', itemId: 'demo-piano', name: 'Piano' });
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
  assert.equal(second.engine.getInstrumentVoice('steel')?.length, 16);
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
