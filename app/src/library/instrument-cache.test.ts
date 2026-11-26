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

test('drum selection: per app piece, two velocity layers with round-robin, from the server piece', async () => {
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
  // kick (key 48 only), snare, closed hat, open hat, crash: 2 layers × 3 RR each = 30; ride is not an app piece.
  assert.equal(played.length, 30);
  assert.ok(played.every(z => z.lokey !== 49 && z.piece !== 'ride'));
  assert.deepEqual([...new Set(played.filter(z => z.piece === 'snare').map(z => z.lovel))], [65, 113]);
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
