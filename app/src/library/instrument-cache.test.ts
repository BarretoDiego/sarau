import assert from 'node:assert/strict';
import test from 'node:test';
import type { AcervoInstrument, AcervoInstrumentZone } from './acervo.ts';
import {
  InstrumentCache, compatibleInstruments, distinctBlobs, toEngineZones, type InstrumentDownloadProgress,
} from './instrument-cache.ts';

const zone = (sha256: string, lokey: number, over: Partial<AcervoInstrumentZone> = {}): AcervoInstrumentZone => ({
  itemId: `i-${sha256}`, sha256, bytes: 100, container: 'flac', lokey, hikey: lokey + 2, rootKey: lokey + 1,
  lovel: 1, hivel: 127, tuneCents: 0, gainDb: 0, seqPosition: 1, seqLength: 1, randLo: 0, randHi: 1,
  loopMode: 'no_loop', loopStart: null, loopEnd: null, piece: null, ...over,
});

function setup(zones: AcervoInstrumentZone[], options: { fail?: Set<string>; delayMs?: number } = {}) {
  const downloads: string[] = [];
  const zoneCalls: string[] = [];
  let saved: string | null = null;
  let active = 0;
  let maxActive = 0;
  const client = {
    listInstruments: async () => [],
    instrumentZones: async (itemId: string) => { zoneCalls.push(itemId); return { itemId, name: 'Piano', family: 'keys' as const, packId: 'p', zones, warnings: ['opcode ignorado: ampeg_release'] }; },
    blobUrl: (sha: string) => `https://acervo.test/v1/blobs/${sha}`,
    headers: () => ({ Authorization: 'Bearer token' }),
  };
  const download = async (url: string, headers: Record<string, string>, key: string) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    downloads.push(`${url} ${headers.Authorization} ${key}`);
    await new Promise(resolve => setTimeout(resolve, options.delayMs ?? 1));
    active -= 1;
    const sha = url.split('/').pop()!;
    if (options.fail?.has(sha)) throw new Error('download failed: HTTP 503');
    return `/cache/${sha}.flac`;
  };
  const store = { load: async () => saved, save: async (value: string) => { saved = value; } };
  const make = () => new InstrumentCache({ client, download, store, concurrency: 4 });
  return { make, downloads, zoneCalls, maxActive: () => maxActive, saved: () => saved, options };
}

test('downloads each distinct blob once, with Bearer, bounded concurrency and progress', async () => {
  const zones = [zone('a', 36), zone('a', 39), zone('b', 42), zone('c', 45), zone('d', 48), zone('e', 51), zone('f', 54)];
  const env = setup(zones, { delayMs: 5 });
  const cache = env.make();
  const progress: InstrumentDownloadProgress[] = [];
  const result = await cache.prepare('piano', { onProgress: value => progress.push(value) });
  assert.equal(env.downloads.length, 6, 'sha "a" is shared by two zones');
  assert.ok(env.downloads.every(line => line.includes('Bearer token') && line.includes('acervo-blob:')));
  assert.ok(env.maxActive() <= 4);
  assert.equal(result.zones.length, 7);
  assert.equal(result.zones[1].path, '/cache/a.flac');
  assert.equal(result.fromCache, false);
  assert.deepEqual(result.warnings, ['opcode ignorado: ampeg_release']);
  assert.equal(progress[0].done, 0);
  assert.deepEqual(progress.at(-1), { done: 6, total: 6, bytesDone: 600, bytesTotal: 600, fraction: 1 });
});

test('concurrent prepares share in-flight downloads', async () => {
  const env = setup([zone('a', 36), zone('b', 40)], { delayMs: 5 });
  const cache = env.make();
  await Promise.all([cache.prepare('piano'), cache.prepare('piano')]);
  assert.equal(env.downloads.length, 2);
});

test('second time is instant from the persisted index, even in a new session', async () => {
  const env = setup([zone('a', 36), zone('b', 40)]);
  const first = env.make();
  await first.prepare('piano');
  await first.flush();
  const second = env.make();
  assert.deepEqual([...await second.readyItems()], ['piano']);
  const again = await second.prepare('piano');
  assert.equal(again.fromCache, true);
  assert.equal(env.downloads.length, 2, 'no new downloads');
  assert.equal(env.zoneCalls.length, 1, 'zones are not fetched again');
});

test('a failure keeps what arrived, and the retry resumes from there', async () => {
  const fail = new Set(['c']);
  const env = setup([zone('a', 36), zone('b', 40), zone('c', 44)], { fail });
  const cache = env.make();
  await assert.rejects(cache.prepare('piano'), /HTTP 503/);
  const before = env.downloads.length;
  assert.equal(before, 3);
  assert.deepEqual([...await cache.readyItems()], [], 'not ready while a blob is missing');
  fail.clear();
  const retried = await cache.prepare('piano');
  assert.equal(env.downloads.length, 4, 'only the failed blob downloads again');
  assert.equal(retried.zones.length, 3);
});

test('cancel stops scheduling new downloads', async () => {
  const env = setup(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((sha, i) => zone(sha, 36 + i * 3)), { delayMs: 10 });
  const cache = new InstrumentCache({
    client: { listInstruments: async () => [], instrumentZones: async () => ({ itemId: 'x', name: 'x', family: 'keys', packId: 'p', zones: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((sha, i) => zone(sha, 36 + i * 3)), warnings: [] }), blobUrl: sha => `https://x/${sha}`, headers: () => ({}) },
    download: async (url) => { await new Promise(resolve => setTimeout(resolve, 10)); return `/c/${url}`; },
    store: { load: async () => null, save: async () => {} },
    concurrency: 2,
  });
  const controller = new AbortController();
  const started: number[] = [];
  const job = cache.prepare('x', { signal: controller.signal, onProgress: p => started.push(p.done) });
  setTimeout(() => controller.abort(), 5);
  await assert.rejects(job, (error: Error) => error.name === 'AbortError');
  assert.ok(Math.max(...started) < 8);
  void env;
});

test('cancel waits for in-flight downloads, reports nothing after it, and keeps what finished', async () => {
  const shas = ['a', 'b', 'c', 'd', 'e', 'f'];
  const zones = shas.map((sha, i) => zone(sha, 36 + i * 3));
  const finished: string[] = [];
  const downloaded: string[] = [];
  const cache = new InstrumentCache({
    client: { listInstruments: async () => [], instrumentZones: async () => ({ itemId: 'x', name: 'x', family: 'keys', packId: 'p', zones, warnings: [] }), blobUrl: sha => sha, headers: () => ({}) },
    // Different lengths: one worker finishes (after the cancel) long before the other.
    download: async sha => {
      downloaded.push(sha);
      await new Promise(resolve => setTimeout(resolve, sha === 'a' ? 10 : 40));
      finished.push(sha);
      return `/c/${sha}`;
    },
    store: { load: async () => null, save: async () => {} },
    concurrency: 2,
  });
  const controller = new AbortController();
  const progress: number[] = [];
  const job = cache.prepare('x', { signal: controller.signal, onProgress: p => progress.push(p.done) });
  setTimeout(() => controller.abort(), 5);
  await assert.rejects(job, (error: Error) => error.name === 'AbortError');
  assert.deepEqual(finished.sort(), ['a', 'b'], 'the rejection waits for both in-flight downloads');
  const progressAtReject = progress.length;
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.deepEqual(progress, [0], 'no progress after the cancel');
  assert.equal(progress.length, progressAtReject);
  // What finished during the cancel is in the index: the retry downloads only the rest.
  await cache.prepare('x');
  assert.deepEqual(downloaded.sort(), shas);
});

/** Servidor simulado com zonas, fingerprint e blobs que podem mudar (ou ficar fora do ar). */
function revisedServer(initial: { zones: AcervoInstrumentZone[]; fingerprint?: string }) {
  const server = { ...initial, offline: false, blobs: new Set(initial.zones.map(z => z.sha256)) };
  const zoneCalls: string[] = [];
  const downloads: string[] = [];
  let saved: string | null = null;
  const client = {
    listInstruments: async () => [],
    instrumentZones: async (itemId: string) => {
      zoneCalls.push(itemId);
      if (server.offline) throw new Error('Network request failed');
      return { itemId, name: 'Piano', family: 'keys' as const, packId: 'p', zones: server.zones, warnings: [], ...(server.fingerprint ? { fingerprint: server.fingerprint } : {}) };
    },
    blobUrl: (sha: string) => sha,
    headers: () => ({}),
  };
  const make = () => new InstrumentCache({
    client,
    download: async sha => {
      downloads.push(sha);
      if (server.offline) throw new Error('download failed: -1009');
      if (!server.blobs.has(sha)) throw new Error('download failed: HTTP 404');
      return `/c/${sha}`;
    },
    store: { load: async () => saved, save: async (value: string) => { saved = value; } },
  });
  return { server, zoneCalls, downloads, make };
}

test('cached zones are refetched when the catalog fingerprint changes, and offline the index still plays', async () => {
  const env = revisedServer({ zones: [zone('a', 60)], fingerprint: 'f1' });
  const cache = env.make();
  cache.observeCatalog([{ itemId: 'piano', fingerprint: 'f1' }]);
  await cache.prepare('piano');
  await cache.prepare('piano');
  assert.equal(env.zoneCalls.length, 1, 'same fingerprint: the index is enough');

  // The SFZ changed on the server: new sample, new fingerprint in the catalog.
  env.server.zones = [zone('b', 60)];
  env.server.fingerprint = 'f2';
  env.server.blobs.add('b');
  cache.observeCatalog([{ itemId: 'piano', fingerprint: 'f2' }]);
  const revised = await cache.prepare('piano');
  assert.equal(env.zoneCalls.length, 2);
  assert.equal(revised.zones[0].path, '/c/b');
  await cache.flush();

  // A new session remembers the fingerprint of the stored zones.
  const next = env.make();
  next.observeCatalog([{ itemId: 'piano', fingerprint: 'f2' }]);
  assert.equal((await next.prepare('piano')).zones[0].path, '/c/b');
  assert.equal(env.zoneCalls.length, 2);

  // Offline with a newer fingerprint: the index keeps playing.
  env.server.offline = true;
  next.observeCatalog([{ itemId: 'piano', fingerprint: 'f3' }]);
  const offline = await next.prepare('piano');
  assert.equal(offline.zones[0].path, '/c/b');
  assert.equal(offline.fromCache, true);
});

test('a missing blob (404) marks the zones stale and refetches them once before failing', async () => {
  const env = revisedServer({ zones: [zone('old', 60)] });
  const cache = env.make();
  // Zones known from an earlier look (card size), blob not downloaded yet; then the server replaced the sample.
  await cache.describe('piano');
  env.server.zones = [zone('new', 60)];
  env.server.blobs = new Set(['new']);
  const result = await cache.prepare('piano');
  assert.equal(result.zones[0].path, '/c/new');
  assert.deepEqual(env.downloads, ['old', 'new']);
  assert.equal(env.zoneCalls.length, 2, 'one refetch');

  // The server still lists a blob it does not have: exactly one refetch, then the 404 surfaces.
  const broken = revisedServer({ zones: [zone('gone', 60)] });
  broken.server.blobs.clear();
  const other = broken.make();
  await other.describe('piano');
  await assert.rejects(other.prepare('piano'), /HTTP 404/);
  assert.equal(broken.zoneCalls.length, 2);
  assert.deepEqual(broken.downloads, ['gone', 'gone']);
});

test('files cleared by the system are downloaded again', async () => {
  const env = setup([zone('a', 36)]);
  let present = true;
  const cache = new InstrumentCache({
    client: { listInstruments: async () => [], instrumentZones: async () => ({ itemId: 'p', name: 'p', family: 'keys', packId: 'p', zones: [zone('a', 36)], warnings: [] }), blobUrl: sha => `https://x/${sha}`, headers: () => ({}) },
    download: async url => { env.downloads.push(url); return '/c/a.flac'; },
    store: { load: async () => null, save: async () => {} },
    exists: () => present,
  });
  await cache.prepare('p');
  present = false;
  await cache.prepare('p');
  assert.equal(env.downloads.length, 2);
});

test('zones without a local file are dropped and blobs are distinct', () => {
  const zones = [zone('a', 36), zone('b', 40, { bytes: 0 }), zone('a', 44, { bytes: 300 })];
  assert.deepEqual(distinctBlobs(zones), [{ sha256: 'a', bytes: 300 }, { sha256: 'b', bytes: 0 }]);
  assert.deepEqual(toEngineZones(zones, { a: '/a.flac' }).map(z => z.lokey), [36, 44]);
});

test('family filtering follows the contract', () => {
  const instrument = (name: string, family: AcervoInstrument['family'], zoneCount = 10): AcervoInstrument => ({
    itemId: name, name, packId: 'p', packName: 'P', family, zoneCount, totalBytes: 1, keyRange: [21, 108], velocityLayers: 1,
    license: 'CC0-1.0', attribution: null,
  });
  const all = [
    instrument('Piano', 'keys'), instrument('Harpa', 'strings'), instrument('Baixo Yamaha', 'bass'), instrument('Sax Tenor', 'winds'),
    instrument('Sinos Tubulares', 'mallets'), instrument('MuldjordKit', 'drums'), instrument('Vazio', 'keys', 0), instrument('Hang', 'other'),
  ];
  assert.deepEqual(compatibleInstruments('keys', all).map(i => i.name), ['Piano', 'Sinos Tubulares', 'Sax Tenor', 'Hang']);
  assert.deepEqual(compatibleInstruments('strings', all).map(i => i.name), ['Harpa', 'Baixo Yamaha']);
  assert.deepEqual(compatibleInstruments('drums', all).map(i => i.name), ['MuldjordKit']);
});

test('download only what is played: a 352-zone piano keeps one layer per note in 36–83', async () => {
  const { selectPlayedZones, plannedBytes } = await import('./instrument-cache.ts');
  // 88 keys (21–108) × 4 velocity layers, one zone per key and layer (~216 KB each, ~76 MB in all).
  const layers = [[1, 40], [41, 80], [81, 110], [111, 127]];
  const piano = Array.from({ length: 88 }, (_, i) => layers.map(([lovel, hivel], layer) =>
    zone(`k${21 + i}l${layer}`, 21 + i, { hikey: 21 + i, rootKey: 21 + i, lovel, hivel, bytes: 216_000 }))).flat();
  assert.equal(piano.length, 352);
  const played = selectPlayedZones(piano, 'melodic');
  assert.equal(played.length, 48);
  assert.ok(played.every(z => z.lovel === 81 && z.lokey >= 36 && z.lokey <= 83));
  assert.equal(plannedBytes(piano, 'melodic'), 48 * 216_000);
});

test('melodic selection keeps round-robin siblings and the nearest root for uncovered notes', async () => {
  const { selectPlayedZones } = await import('./instrument-cache.ts');
  const zones = [
    zone('a1', 60, { hikey: 62, rootKey: 61, seqPosition: 1, seqLength: 2 }),
    zone('a2', 60, { hikey: 62, rootKey: 61, seqPosition: 2, seqLength: 2 }),
    zone('hi', 100, { hikey: 104, rootKey: 102 }),
    zone('soft', 60, { hikey: 62, rootKey: 61, lovel: 1, hivel: 50 }),
  ];
  // 36–59 and 63–81 borrow the nearest root (61); 82–83 are closer to 102. The soft layer never plays at 100.
  assert.deepEqual(selectPlayedZones(zones, 'melodic').map(z => z.sha256), ['a1', 'a2', 'hi']);
});

test('drum selection: per app piece, the engine layer (holds 100) with round-robin, from the server piece', async () => {
  const { selectPlayedZones } = await import('./instrument-cache.ts');
  const kit = [];
  // MuldjordKit-like: kick on 48/49 (two articulations), snare 50, hats 52/53, crash 58; 8 layers × 3 RR each.
  const pieces: [string, number][] = [['kick', 48], ['kick', 49], ['snare', 50], ['closedHat', 52], ['openHat', 53], ['crash', 58], ['ride', 60]];
  for (const [piece, key] of pieces) {
    for (let layer = 0; layer < 8; layer++) {
      for (let rr = 1; rr <= 3; rr++) {
        kit.push(zone(`${piece}${key}-${layer}-${rr}`, key, {
          hikey: key, rootKey: key, lovel: layer * 16 + 1, hivel: layer * 16 + 16, seqPosition: rr, seqLength: 3,
          piece: piece as never,
        }));
      }
    }
  }
  const played = selectPlayedZones(kit, 'drums');
  // kick (first listed key, 48), snare, closed hat, open hat, crash: 1 layer × 3 RR each = 15; ride is not an app piece.
  assert.equal(played.length, 15);
  assert.ok(played.every(z => z.lokey !== 49 && z.piece !== 'ride'));
  assert.deepEqual([...new Set(played.map(z => z.lovel))], [97], 'the 97–112 layer holds velocity 100');
});

test('drum selection falls back to the GM map when the server sends no piece', async () => {
  const { selectPlayedZones } = await import('./instrument-cache.ts');
  const gm = [zone('kick', 36, { hikey: 36 }), zone('rim', 37, { hikey: 37 }), zone('snare', 38, { hikey: 38 }), zone('tom', 43, { hikey: 43 })];
  assert.deepEqual(selectPlayedZones(gm, 'drums').map(z => z.sha256), ['kick', 'rim', 'snare', 'tom']);
});

test('prepare passes round-robin and loop fields through to the engine zones', async () => {
  const env = setup([zone('a', 60, { hikey: 62, seqPosition: 2, seqLength: 3, randLo: 0.2, randHi: 0.6, loopMode: 'loop_sustain', loopStart: 10, loopEnd: 900 })]);
  const result = await env.make().prepare('piano');
  assert.deepEqual(result.zones[0], {
    path: '/cache/a.flac', lokey: 60, hikey: 62, rootKey: 61, lovel: 1, hivel: 127, tuneCents: 0, gainDb: 0,
    piece: null, seqPosition: 2, seqLength: 3, randLo: 0.2, randHi: 0.6, loopMode: 'loop_sustain', loopStart: 10, loopEnd: 900,
  });
});

// ----- casos compartilhados com o motor (`engine/crates/ssa-ffi/tests/fixtures/zone-selection`) -----

type FixtureZone = Partial<AcervoInstrumentZone> & { id: string };
type SelectionFixture = {
  voice: string;
  zones: FixtureZone[];
  expected?: { pads: Record<string, string[]>; played: string[]; synthDrums?: string[] };
};
const FIXTURES = new URL('../../../engine/crates/ssa-ffi/tests/fixtures/zone-selection/', import.meta.url);

async function selectionFixtures(): Promise<[string, SelectionFixture][]> {
  const { readdir, readFile } = await import('node:fs/promises');
  const names = (await readdir(FIXTURES)).filter(name => name.endsWith('.json')).sort();
  const all = await Promise.all(names.map(async name => [name, JSON.parse(await readFile(new URL(name, FIXTURES), 'utf8'))] as [string, SelectionFixture]));
  return all.filter(([, fixture]) => fixture.expected);
}

test('zone selection matches the engine plan on the shared fixtures', async () => {
  const { selectPlayedZones } = await import('./instrument-cache.ts');
  const { planVoiceZones, DRUM_PIECE_NAMES, FIRST_MELODIC_NOTE } = await import('../engine/instrument-params.ts');
  const { normalizeZone } = await import('./acervo.ts');
  const fixtures = await selectionFixtures();
  assert.ok(fixtures.length >= 4);
  for (const [name, fixture] of fixtures) {
    const drums = fixture.voice === 'drums';
    const zones = fixture.zones.map(({ id, ...rest }) => normalizeZone({ ...rest, itemId: id, sha256: id }));
    const expected = fixture.expected!;
    assert.deepEqual(selectPlayedZones(zones, drums ? 'drums' : 'melodic').map(z => z.sha256), expected.played, `${name}: played`);
    const plan = planVoiceZones(drums, zones);
    const want: Record<string, string[]> = {};
    for (const [key, ids] of Object.entries(expected.pads)) {
      if (drums) { want[key] = ids; continue; }
      const [lo, hi] = key.split('-').map(Number);
      for (let note = lo; note <= hi; note++) want[note] = ids;
    }
    const got: Record<string, string[]> = {};
    for (const pad of plan.pads) got[drums ? DRUM_PIECE_NAMES[pad.slot] : FIRST_MELODIC_NOTE + pad.slot] = pad.zones.map(i => zones[i].sha256);
    assert.deepEqual(got, want, `${name}: pads`);
    if (drums) assert.deepEqual(plan.synthDrums.map(i => DRUM_PIECE_NAMES[i]), expected.synthDrums, `${name}: synth drums`);
  }
});
