import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  acervoItemQuery, acervoShowsPacks, acervoTypeParam, buildImportRequest, chipCount, countsLine, defaultSource, emptySuggestion, filterPacks,
  importOutcome, isPlayable, localTrack, mergePage, NO_FILTERS, packByline, parseSourcePrefs, previewWindow, safeFileName, sourceTabs,
  totalCounts, trackMetaParts, typeBadge, vitrolaSections,
} from './browser-model.ts';
import type { LibraryCollection, LibraryTrack } from './types.ts';

const track = (id: string, extra: Partial<LibraryTrack> = {}): LibraryTrack => ({ id, source: 'acervo', title: id, coverSeed: id, ...extra });
const ok = <T,>(value: T) => ({ status: 'fulfilled' as const, value });
const fail = (message: string) => ({ status: 'rejected' as const, reason: new Error(message) });

test('source tabs stay visible when a source is not paired', () => {
  const tabs = sourceTabs({ demo: false, vitrolaPaired: false, acervoPaired: true });
  assert.deepEqual(tabs.map(tab => [tab.id, tab.label, tab.paired]), [
    ['vitrola', 'Vitrola', false], ['acervo', 'Acervo', true], ['device', 'Neste aparelho', true],
  ]);
  assert.deepEqual(sourceTabs({ demo: false, vitrolaPaired: true, acervoPaired: false, acervoOnly: true }).map(tab => [tab.id, tab.paired]), [['acervo', false]]);
  assert.deepEqual(sourceTabs({ demo: true, vitrolaPaired: false, acervoPaired: false }).map(tab => tab.id), ['demo']);
});

test('default tab: last used per mode, else the first paired source in the mode order', () => {
  const both = sourceTabs({ demo: false, vitrolaPaired: true, acervoPaired: true });
  assert.equal(defaultSource(both, 'dj'), 'vitrola');
  assert.equal(defaultSource(both, 'pads'), 'acervo');
  assert.equal(defaultSource(both, 'studio'), 'acervo');
  assert.equal(defaultSource(both, 'dj', null, true), 'acervo', 'samples always start in the Acervo');
  assert.equal(defaultSource(both, 'dj', 'acervo'), 'acervo');
  assert.equal(defaultSource(both, 'pads', 'device'), 'device');

  const onlyVitrola = sourceTabs({ demo: false, vitrolaPaired: true, acervoPaired: false });
  assert.equal(defaultSource(onlyVitrola, 'pads'), 'vitrola', 'skips the unpaired Acervo');
  assert.equal(defaultSource(onlyVitrola, 'pads', 'acervo'), 'vitrola', 'ignores a remembered source that lost its pairing');

  const none = sourceTabs({ demo: false, vitrolaPaired: false, acervoPaired: false });
  assert.equal(defaultSource(none, 'dj'), 'vitrola', 'shows the pairing prompt of the preferred source, not an empty device list');
  assert.equal(defaultSource(none, 'pads'), 'acervo');
  assert.equal(defaultSource(sourceTabs({ demo: false, vitrolaPaired: true, acervoPaired: true, acervoOnly: true }), 'dj', 'vitrola'), 'acervo');
});

test('remembered sources parse defensively', () => {
  assert.deepEqual(parseSourcePrefs('{"dj":"acervo","pads":"device","studio":"demo","x":"vitrola"}'), { dj: 'acervo', pads: 'device' });
  assert.deepEqual(parseSourcePrefs('not json'), {});
  assert.deepEqual(parseSourcePrefs('[1]'), {});
  assert.deepEqual(parseSourcePrefs(null), {});
});

test('Vitrola opens with Recentes, Aleatórias, Álbuns and Playlists; empty sections disappear', () => {
  const albums: LibraryCollection[] = [{ id: 'al', title: 'Álbum', coverSeed: 'al', kind: 'album' }];
  const sections = vitrolaSections({
    recent: ok([track('r1', { source: 'vitrola' })]), random: ok([track('x1', { source: 'vitrola' })]),
    albums: ok(albums), playlists: ok([]),
  });
  assert.deepEqual(sections.map(section => [section.id, section.title]), [['recent', 'Recentes'], ['random', 'Aleatórias'], ['albums', 'Álbuns']]);
});

test('a failing Vitrola section keeps its error while the rest still opens; all failing throws', () => {
  const sections = vitrolaSections({ recent: ok([track('r1')]), random: fail('sem aleatórias'), albums: ok([]), playlists: fail('403') });
  assert.deepEqual(sections.map(section => [section.id, section.error]), [['recent', undefined], ['random', 'sem aleatórias'], ['playlists', '403']]);
  assert.throws(() => vitrolaSections({ recent: fail('offline'), random: fail('offline'), albums: fail('offline'), playlists: fail('offline') }), /offline/);
});

const packs: LibraryCollection[] = [
  { id: 'p1', title: 'Bateria Acústica', author: 'Coletivo', license: 'cc0', coverSeed: 'p1', kind: 'pack', countsByType: { sample: 120, loop: 4 } },
  { id: 'p2', title: 'Piano de Cauda', author: 'Meta', license: 'cc-by', coverSeed: 'p2', kind: 'pack', countsByType: { instrument: 1, sample: 88 } },
  { id: 'p3', title: 'Salas e Igrejas', coverSeed: 'p3', kind: 'pack', countsByType: { ir: 99 } },
];

test('Acervo type chips map to the item query and filter packs by content', () => {
  assert.equal(acervoTypeParam('all'), 'sample,loop,kit,instrument,ir');
  assert.equal(acervoTypeParam('kit'), 'kit,instrument');
  assert.equal(acervoTypeParam('loop', true), 'sample', 'samplesOnly wins');
  assert.deepEqual(filterPacks(packs, '', 'ir').map(pack => pack.id), ['p3']);
  assert.deepEqual(filterPacks(packs, '', 'kit').map(pack => pack.id), ['p2']);
  assert.deepEqual(filterPacks(packs, 'acustica', 'all').map(pack => pack.id), ['p1'], 'search ignores accents and case');
  assert.deepEqual(filterPacks(packs, 'meta piano', 'all').map(pack => pack.id), ['p2'], 'every word matches name or author');
});

test('Acervo counts and pack lines', () => {
  const totals = totalCounts(packs);
  assert.deepEqual(totals, { sample: 208, loop: 4, instrument: 1, ir: 99 });
  assert.equal(chipCount(totals, 'all'), 312);
  assert.equal(chipCount(totals, 'kit'), 1);
  assert.equal(countsLine(packs[1].countsByType), '88 samples · 1 instrumento');
  assert.equal(countsLine({ sample: 2640, loop: 85, ir: 99, instrument: 12 }), '2.640 samples · 85 loops · 12 instrumentos · 99 IRs');
  assert.equal(packByline(packs[1]), 'Meta · CC BY');
  assert.equal(packByline(packs[2]), '');
});

test('Acervo item query carries search, pack, type, BPM range, key and cursor', () => {
  const query = acervoItemQuery({ query: '  kick ', pack: 'p1', filters: { chip: 'sample', bpm: 'house', key: 'A:minor' }, cursor: '60' });
  assert.deepEqual(query, { q: 'kick', type: 'sample', pack: 'p1', bpmMin: 110, bpmMax: 130, key: 'A', scale: 'minor', sort: 'name', limit: 60, cursor: '60' });
  const open = acervoItemQuery({ filters: NO_FILTERS });
  assert.equal(open.q, undefined);
  assert.equal(open.bpmMin, undefined);
  assert.equal(open.key, undefined);
  assert.equal(acervoItemQuery({ filters: { ...NO_FILTERS, bpm: 'faster' } }).bpmMax, undefined);
});

test('Acervo opens on packs; search, BPM/key or a pack switch to the sound list', () => {
  assert.equal(acervoShowsPacks({ query: '', filters: NO_FILTERS, view: 'packs' }), true);
  assert.equal(acervoShowsPacks({ query: '', filters: { ...NO_FILTERS, chip: 'loop' }, view: 'packs' }), true, 'type chips also filter packs');
  assert.equal(acervoShowsPacks({ query: 'kick', filters: NO_FILTERS, view: 'packs' }), false);
  assert.equal(acervoShowsPacks({ query: '', filters: { ...NO_FILTERS, bpm: 'mid' }, view: 'packs' }), false);
  assert.equal(acervoShowsPacks({ query: '', pack: 'p1', filters: NO_FILTERS, view: 'packs' }), false);
  assert.equal(acervoShowsPacks({ query: '', filters: NO_FILTERS, view: 'sounds' }), false);
});

test('pagination merges pages without duplicates and stops on a stuck cursor', () => {
  const first = { tracks: [track('a'), track('b')] };
  assert.deepEqual(mergePage(first, { tracks: [track('b'), track('c')], nextCursor: '4' }, '2'), { tracks: [track('a'), track('b'), track('c')], nextCursor: '4' });
  assert.equal(mergePage(first, { tracks: [track('c')], nextCursor: '2' }, '2').nextCursor, null, 'same cursor');
  assert.equal(mergePage(first, { tracks: [track('a')], nextCursor: '9' }, '2').nextCursor, null, 'nothing new');
  assert.equal(mergePage(first, { tracks: [], nextCursor: null }, '2').nextCursor, null);
});

test('standard row: type badge and BPM · tom · duração · origem', () => {
  const sample = track('kick', { itemType: 'sample', bpm: 128, key: '8A', durationSecs: 0.42, packName: 'Bateria Acústica' });
  assert.equal(typeBadge(sample), 'Sample');
  assert.deepEqual(trackMetaParts(sample), ['128 BPM', '8A', '0,4 s', 'Bateria Acústica']);
  const song = track('s', { source: 'vitrola', artist: 'Ana Fita', album: 'Garoa', durationSecs: 245, bpm: 122.5 });
  assert.equal(typeBadge(song), 'Faixa');
  assert.deepEqual(trackMetaParts(song), ['122,5 BPM', '4:05', 'Ana Fita — Garoa']);
  assert.equal(isPlayable(track('sfz', { itemType: 'instrument' })), false);
  assert.equal(isPlayable(track('ir', { itemType: 'ir' })), true);
  assert.deepEqual(previewWindow(song), { startSecs: 60, maxSecs: 20 });
  assert.deepEqual(previewWindow(sample), { startSecs: 0, maxSecs: 15 });
});

test('"nenhum resultado" suggests what to change', () => {
  assert.match(emptySuggestion({ query: 'x', filters: { ...NO_FILTERS, key: 'C:major' }, source: 'acervo' }), /limpe os filtros/);
  assert.match(emptySuggestion({ query: 'x', filters: { ...NO_FILTERS, chip: 'ir' }, source: 'acervo' }), /Tudo/);
  assert.match(emptySuggestion({ query: 'x', filters: NO_FILTERS, pack: true, source: 'acervo' }), /fora deste pack/);
  assert.match(emptySuggestion({ query: 'x', source: 'vitrola' }), /artista/);
});

test('local files become device tracks with safe names', () => {
  const local = localTrack({ uri: 'file:///docs/sarau/Kick%2001.wav', name: 'Kick 01.wav', size: 52_000, mimeType: '' });
  assert.equal(local.source, 'device');
  assert.equal(local.title, 'Kick 01');
  assert.equal(local.mimeType, 'audio/wav');
  assert.equal(local.localUri, 'file:///docs/sarau/Kick%2001.wav');
  assert.equal(typeBadge(local), 'Arquivo');
  assert.deepEqual(trackMetaParts(local), ['51 KB']);
  assert.equal(safeFileName('../../etc/pass?wd.wav'), 'passwd.wav');
  assert.match(safeFileName('..'), /^som-\d+\.wav$/);
});

test('"Enviar ao Acervo" builds the multipart POST /v1/imports contract', () => {
  const request = buildImportRequest({ baseUrl: 'https://homelab.example.org:8560/qualquer', token: 'tok' },
    { name: 'Break.flac' }, { pack: '  Gravações  ', license: 'cc-by', kind: 'loop', attribution: 'Ana', tags: 'Bateria, , Funk' });
  assert.deepEqual(request, {
    url: 'https://homelab.example.org:8560/v1/imports',
    fieldName: 'file',
    mimeType: 'audio/flac',
    headers: { Authorization: 'Bearer tok' },
    parameters: { pack: 'Gravações', license: 'cc-by', type: 'loop', attribution: 'Ana', tags: 'bateria,funk' },
  });
  const auto = buildImportRequest({ baseUrl: 'https://h.example.org', token: 't' }, { name: 'x.wav', mimeType: 'audio/x-wav' },
    { pack: '', license: 'personal', kind: 'auto' });
  assert.deepEqual(auto.parameters, { pack: 'Neste aparelho', license: 'personal' }, 'auto type lets the server classify');
  assert.equal(auto.mimeType, 'audio/x-wav');
  assert.throws(() => buildImportRequest({ baseUrl: 'https://h.example.org', token: 't' }, { name: 'x.wav' }, { pack: 'p', license: 'cc-by', kind: 'auto' }), /atribuição/);
  assert.throws(() => buildImportRequest({ baseUrl: 'http://h.example.org', token: 't' }, { name: 'x.wav' }, { pack: 'p', license: 'cc0', kind: 'auto' }), /HTTPS/);
});

test('import outcomes read the server report', () => {
  const accepted = importOutcome(202, JSON.stringify({ importId: 'imp', packId: 'pk', status: 'analyzing', items: [{ itemId: 'i' }], errors: [] }));
  assert.deepEqual([accepted.ok, accepted.importId, accepted.packId], [true, 'imp', 'pk']);
  const rejected = importOutcome(202, JSON.stringify({ importId: 'imp', items: [], errors: [{ path: 'x.mid', error: 'formato não suportado' }] }));
  assert.equal(rejected.ok, false);
  assert.match(rejected.message, /formato não suportado/);
  assert.match(importOutcome(403, '{"error":"forbidden"}').message, /dono/);
  assert.match(importOutcome(413, '').message, /limite/);
  assert.equal(importOutcome(500, 'oops').ok, false);
});
