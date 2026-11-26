import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AcervoHttpError, createAcervoClient } from './acervo.ts';

test('requests playable items with the same filters on every cursor page', async () => {
  const requests: URL[] = [];
  const acervo = createAcervoClient({ baseUrl: 'https://acervo.example.org', token: 'fixture' }, async url => {
    requests.push(new URL(url));
    const later = requests.length === 2;
    return { ok: true, status: 200, json: async () => ({
      items: [later ? { id: 'kick', type: 'sample', name: 'Kick' } : { id: 'break', type: 'loop', name: 'Break' }],
      nextCursor: later ? null : '50',
    }) };
  });

  const filter = { q: 'bateria & baixo', pack: 'vinil/01' };
  const first = await acervo.playableItems(filter);
  assert.equal(first.nextCursor, '50');
  const second = await acervo.playableItems({ ...filter, cursor: first.nextCursor ?? undefined });
  assert.deepEqual(second.items.map(item => item.id), ['kick']);
  assert.equal(second.nextCursor, null);
  assert.deepEqual(requests.map(request => Object.fromEntries(request.searchParams)), [
    { type: 'sample,loop', ...filter },
    { type: 'sample,loop', ...filter, cursor: '50' },
  ]);
});

test('applies a single sound type and preserves the selected pack in a search', async () => {
  const client = createAcervoClient({ baseUrl: 'https://acervo.example.org', token: 'fixture' }, async url => {
    const request = new URL(url);
    assert.equal(request.pathname, '/v1/items');
    assert.deepEqual(Object.fromEntries(request.searchParams), { q: 'caixa', pack: 'kit-1', type: 'sample' });
    return { ok: true, status: 200, json: async () => ({ items: [] }) };
  });
  assert.deepEqual(await client.playableItems({ q: 'caixa', pack: 'kit-1', type: 'sample' }), { items: [], nextCursor: null });
});

test('collects packs across pages with the catalog counts and deduplicates overlapping results', async () => {
  const cursors: Array<string | null> = [];
  const first = { id: 'pack-1', name: 'Bateria', itemCount: 2, countsByType: { sample: 2 } };
  const second = { id: 'pack-2', name: 'Orquestra', itemCount: 3, countsByType: { instrument: 3 } };
  const client = createAcervoClient({ baseUrl: 'https://acervo.example.org', token: 'fixture' }, async url => {
    const request = new URL(url);
    assert.equal(request.pathname, '/v1/packs');
    const cursor = request.searchParams.get('cursor');
    cursors.push(cursor);
    return { ok: true, status: 200, json: async () => cursor
      ? { packs: [first, second], nextCursor: null }
      : { packs: [first], nextCursor: '100' } };
  });
  assert.deepEqual(await client.allPacks(), [first, second]);
  assert.deepEqual(cursors, [null, '100']);
});

const respond = (body: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test('lists the Acervo instruments with the contract fields and the bearer token', async () => {
  const instrument = {
    itemId: 'sfz-1', name: 'Piano', packId: 'pk', packName: 'Meta Open Sound - Piano 1.0.0', family: 'keys', zoneCount: 88,
    totalBytes: 123456789, keyRange: [21, 108], velocityLayers: 2, license: 'CC0-1.0', attribution: null, fingerprint: 'c'.repeat(64),
  };
  const client = createAcervoClient({ baseUrl: 'https://acervo.example.org', token: 'tok' }, async (url, init) => {
    assert.equal(new URL(url).pathname, '/v1/instruments');
    assert.deepEqual(init?.headers, { Authorization: 'Bearer tok' });
    return respond({ instruments: [instrument] });
  });
  assert.deepEqual(await client.listInstruments(), [instrument]);
  const empty = createAcervoClient({ baseUrl: 'https://acervo.example.org', token: 'tok' }, async () => respond({}));
  assert.deepEqual(await empty.listInstruments(), []);
});

test('reads instrument zones with round-robin, loop and drum piece; encodes the id; 404/422 as AcervoHttpError', async () => {
  const full = {
    itemId: 'z1', sha256: 'f'.repeat(64), bytes: 1234, container: 'flac', lokey: 48, hikey: 49, rootKey: 48, lovel: 1, hivel: 127,
    tuneCents: 0, gainDb: -1.5, seqPosition: 2, seqLength: 3, randLo: 0.33, randHi: 0.66,
    loopMode: 'loop_sustain', loopStart: 100, loopEnd: 4000, piece: 'kick',
  };
  const legacy = { itemId: 'z2', sha256: 'e'.repeat(64), bytes: 10, container: null, lokey: 36, hikey: 38, rootKey: 37, lovel: 1, hivel: 127, tuneCents: 0, gainDb: 0 };
  const client = createAcervoClient({ baseUrl: 'https://acervo.example.org', token: 'tok' }, async url => {
    const path = new URL(url).pathname;
    if (path === '/v1/items/a%2Fb/instrument') {
      return respond({ itemId: 'a/b', name: 'Kit', family: 'drums', packId: 'pk', fingerprint: 'd'.repeat(64), zones: [full, legacy, { ...legacy, piece: 'cowbell', loopMode: 'x' }], warnings: ['w'] });
    }
    return respond({ error: 'not_found' }, path.includes('missing') ? 404 : 422);
  });
  const zones = await client.instrumentZones('a/b');
  assert.deepEqual([zones.itemId, zones.family, zones.warnings, zones.fingerprint], ['a/b', 'drums', ['w'], 'd'.repeat(64)]);
  assert.deepEqual(zones.zones[0], full);
  assert.deepEqual(zones.zones[1], {
    ...legacy, seqPosition: 1, seqLength: 1, randLo: 0, randHi: 1, loopMode: 'no_loop', loopStart: null, loopEnd: null, piece: null,
  }, 'older servers get SFZ defaults');
  assert.deepEqual([zones.zones[2].piece, zones.zones[2].loopMode], [null, 'no_loop'], 'unknown enum values are dropped');
  await assert.rejects(client.instrumentZones('missing'), (error: unknown) => error instanceof AcervoHttpError && error.status === 404);
  await assert.rejects(client.instrumentZones('empty'), (error: unknown) => error instanceof AcervoHttpError && error.status === 422);
});

test('faceted item search passes BPM, key, scale, sort and limit and always returns a page', async () => {
  const client = createAcervoClient({ baseUrl: 'https://acervo.example.org', token: 'tok' }, async url => {
    const request = new URL(url);
    assert.deepEqual(Object.fromEntries(request.searchParams), {
      type: 'sample,loop', bpmMin: '110', bpmMax: '130', key: 'A', scale: 'minor', sort: 'name', limit: '60', cursor: '60',
    });
    return respond({ items: [{ id: 'i', type: 'loop', name: 'Break' }] });
  });
  const page = await client.items({ type: 'sample,loop', bpmMin: 110, bpmMax: 130, key: 'A', scale: 'minor', sort: 'name', limit: 60, cursor: '60' });
  assert.deepEqual(page, { items: [{ id: 'i', type: 'loop', name: 'Break' }], nextCursor: null });
  assert.equal(client.importUrl(), 'https://acervo.example.org/v1/imports');
});
