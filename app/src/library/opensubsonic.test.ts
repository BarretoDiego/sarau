import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildSubsonicUrl, coverArtUrl, createSubsonicClient, describeRequest, normalizeBaseUrl, originalFileUrl, rawStreamUrl, redactUrl, songCacheKey,
} from './opensubsonic.ts';
import { acervoUrl, authHeaders, isSuiteManifest, toCamelot } from './acervo.ts';

const KEY = 'f'.repeat(64);
const conn = { baseUrl: 'https://music.tail1.ts.net:8475/paired/', auth: { kind: 'apiKey' as const, apiKey: KEY } };

test('builds REST URLs with apiKey auth and JSON format', () => {
  const url = new URL(buildSubsonicUrl(conn, 'getAlbum', { id: 'al-1' }));
  assert.equal(url.origin + url.pathname, 'https://music.tail1.ts.net:8475/paired/rest/getAlbum.view');
  assert.equal(url.searchParams.get('apiKey'), KEY);
  assert.equal(url.searchParams.get('f'), 'json');
  assert.equal(url.searchParams.get('c'), 'Sarau');
  assert.equal(url.searchParams.get('id'), 'al-1');
  assert.equal(url.searchParams.get('u'), null);
});

test('token auth uses u/t/s and the original-file URLs ask for lossless', () => {
  const token = { baseUrl: 'https://nav.example.org', auth: { kind: 'token' as const, username: 'dj', token: 'abc', salt: 'xyz' } };
  const url = new URL(originalFileUrl(token, 'song 1'));
  assert.equal(url.pathname, '/rest/download.view');
  assert.equal(url.searchParams.get('id'), 'song 1');
  assert.equal(url.searchParams.get('t'), 'abc');
  assert.equal(new URL(rawStreamUrl(token, 's')).searchParams.get('format'), 'raw');
  assert.equal(new URL(coverArtUrl(token, 'c', 300)).searchParams.get('size'), '300');
});

test('redaction removes every credential parameter', () => {
  const raw = buildSubsonicUrl({ baseUrl: 'https://nav.example.org', auth: { kind: 'token', username: 'dj', token: 'tok', salt: 'salt' } }, 'ping');
  const safe = redactUrl(raw);
  for (const secret of ['tok', 'salt', '=dj']) assert.ok(!safe.includes(secret), `${secret} leaked: ${safe}`);
  assert.ok(safe.includes('t=***'));
  const described = describeRequest(conn, 'getSong', { id: 'x' });
  assert.ok(!described.includes(KEY));
  assert.ok(described.includes('apiKey=***'));
  assert.equal(redactUrl('nope'), '[url inválida]');
});

test('cache keys and base URLs never carry credentials', () => {
  assert.equal(songCacheKey(conn, 's-9'), 'vitrola:music.tail1.ts.net:8475:s-9');
  assert.throws(() => normalizeBaseUrl('http://nav.example.org'));
  assert.throws(() => normalizeBaseUrl('https://u:p@nav.example.org'));
  assert.throws(() => buildSubsonicUrl(conn, '../admin'));
});

test('client errors never echo the credentialed URL', async () => {
  const logged: string[] = [];
  const failing = async (url: string) => { logged.push(url); throw new Error(`network down for ${url}`); };
  const client = createSubsonicClient(conn, failing);
  await assert.rejects(client.ping(), (error: Error) => !error.message.includes(KEY));
  assert.ok(logged[0].includes(KEY)); // the transport needs it…
  const denied = createSubsonicClient(conn, async () => ({ ok: true, status: 200, json: async () => ({ 'subsonic-response': { status: 'failed', error: { code: 40 } } }) }));
  await assert.rejects(denied.ping(), /recusou/);
});

test('Vitrola library still opens when the pairing gateway forbids listing playlists', async () => {
  const album = { id: 'album-1', name: 'Álbum' };
  const client = createSubsonicClient(conn, async url => new URL(url).pathname.endsWith('/getPlaylists.view')
    ? { ok: false, status: 403, json: async () => ({ error: 'Este pareamento permite apenas ler e reproduzir a biblioteca.' }) }
    : { ok: true, status: 200, json: async () => ({ 'subsonic-response': { status: 'ok', albumList2: { album: [album] } } }) });

  assert.deepEqual(await Promise.all([client.albums('newest', 30), client.playlists()]), [[album], []]);
});

test('playlist failures still surface when the device lacks authorization or the server is down', async () => {
  for (const status of [401, 503]) {
    const client = createSubsonicClient(conn, async () => ({ ok: false, status, json: async () => ({}) }));
    await assert.rejects(client.playlists(), new RegExp(`HTTP ${status}`));
  }
});

test('playlists are listed when the server supports them', async () => {
  const playlist = { id: 'playlist-1', name: 'Set' };
  const client = createSubsonicClient(conn, async () => ({
    ok: true, status: 200,
    json: async () => ({ 'subsonic-response': { status: 'ok', playlists: { playlist: [playlist] } } }),
  }));
  assert.deepEqual(await client.playlists(), [playlist]);
});

test('discovery uses only permitted album calls and balances playable tracks across albums', async () => {
  const requests: string[] = [];
  const client = createSubsonicClient(conn, async url => {
    const request = new URL(url);
    assert.equal(request.pathname, '/paired/rest/getAlbum.view');
    const id = request.searchParams.get('id') ?? '';
    requests.push(id);
    if (id === 'unavailable') return { ok: false, status: 404, json: async () => ({}) };
    const song = Array.from({ length: 6 }, (_, index) => ({ id: `${id}-${index}`, title: `Faixa ${index + 1}` }));
    return { ok: true, status: 200, json: async () => ({ 'subsonic-response': { status: 'ok', album: { id, song } } }) };
  });
  const songs = await client.recentSongs([
    { id: 'one', name: 'Um' }, { id: 'unavailable', name: 'Dois' }, { id: 'three', name: 'Três' },
  ]);
  assert.deepEqual(requests, ['one', 'unavailable', 'three']);
  assert.deepEqual(songs.map(song => song.id), ['one-0', 'three-0', 'one-1', 'three-1', 'one-2', 'three-2', 'one-3', 'three-3', 'one-4', 'three-4']);
});

test('Vitrola song search follows the server offset and signals the last page', async () => {
  const requests: URL[] = [];
  const client = createSubsonicClient(conn, async url => {
    const request = new URL(url);
    requests.push(request);
    const count = request.searchParams.has('songOffset') ? 1 : 60;
    const song = Array.from({ length: count }, (_, index) => ({ id: String(index), title: 'Faixa' }));
    return { ok: true, status: 200, json: async () => ({ 'subsonic-response': { status: 'ok', searchResult3: { song } } }) };
  });
  const first = await client.search('samba');
  assert.equal(first.nextCursor, '60');
  const next = await client.search('samba', first.nextCursor ?? undefined);
  assert.equal(requests[1]?.searchParams.get('query'), 'samba');
  assert.equal(requests[1]?.searchParams.get('songOffset'), '60');
  assert.equal(requests[1]?.searchParams.get('albumCount'), '0');
  assert.equal(next.nextCursor, null);
});

test('Acervo: Bearer header (never query), manifest check, Camelot', () => {
  const url = acervoUrl('https://sarau.tail1.ts.net:8560', '/v1/items', { q: 'kick', type: undefined });
  assert.equal(url, 'https://sarau.tail1.ts.net:8560/v1/items?q=kick');
  assert.deepEqual(authHeaders({ baseUrl: 'https://x.example.org', token: 'abc' }), { Authorization: 'Bearer abc' });
  assert.ok(isSuiteManifest({ suite: 'selfstream', app: 'sarau' }, ['sarau', 'acervo']));
  assert.ok(!isSuiteManifest({ suite: 'selfstream', app: 'vitrola' }, 'sarau'));
  assert.ok(!isSuiteManifest({ app: 'sarau' }));
  assert.equal(toCamelot('A', 'minor'), '8A');
  assert.equal(toCamelot('C', 'major'), '8B');
  assert.equal(toCamelot('Bb', 'minor'), '3A');
  assert.equal(toCamelot(undefined), '');
});

test('random songs use getRandomSongs and fall back to random albums on the paired gateway', async () => {
  const calls: string[] = [];
  const ok = (payload: unknown) => ({ ok: true, status: 200, json: async () => ({ 'subsonic-response': { status: 'ok', ...payload as object } }) });
  const client = createSubsonicClient(conn, async url => {
    const endpoint = new URL(url).pathname.split('/').pop() ?? '';
    calls.push(endpoint);
    if (endpoint === 'getRandomSongs.view') return { ok: false, status: 403, json: async () => ({}) };
    if (endpoint === 'getAlbumList2.view') {
      assert.equal(new URL(url).searchParams.get('type'), 'random');
      return ok({ albumList2: { album: [{ id: 'a1', name: 'A' }, { id: 'a2', name: 'B' }] } });
    }
    const id = new URL(url).searchParams.get('id');
    return ok({ album: { id, name: id, song: [{ id: `${id}-1`, title: '1' }, { id: `${id}-2`, title: '2' }] } });
  });
  const songs = await client.randomSongs(3);
  assert.deepEqual(songs.map(song => song.id), ['a1-1', 'a2-1', 'a1-2'], 'alternates albums');
  assert.deepEqual(calls.slice(0, 2), ['getRandomSongs.view', 'getAlbumList2.view']);

  const direct = createSubsonicClient(conn, async () => ok({ randomSongs: { song: [{ id: 's', title: 'S' }] } }));
  assert.deepEqual((await direct.randomSongs()).map(song => song.id), ['s']);
});
