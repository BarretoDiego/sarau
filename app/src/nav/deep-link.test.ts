import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LibraryTrack } from '../library/types.ts';
import { buildDjLoadLink, parseDeepLink, resolveTrackDeepLink } from './deep-link.ts';

const mixLink = { kind: 'dj-load', songId: 'song-1', deck: 1 } as const;
const sampleLink = { kind: 'pads-sample', songId: 'song-1', bank: 2, pad: 15 } as const;
const track: LibraryTrack = { source: 'vitrola', id: 'song-1', title: 'Faixa de teste', coverSeed: 'album-1' };

test('offers Vitrola pairing before trying to resolve an incoming track', async () => {
  let lookupStarted = false;
  const result = await resolveTrackDeepLink(mixLink, false, async () => {
    lookupStarted = true;
    return null;
  }, () => true);

  assert.deepEqual(result, { kind: 'connect-vitrola' });
  assert.equal(lookupStarted, false);
});

test('falls back to the destination mode when a linked track cannot be opened', async () => {
  const result = await resolveTrackDeepLink(sampleLink, true, async () => null, () => true);
  assert.deepEqual(result, { kind: 'track-unavailable', screen: 'pads' });
});

test('a failed lookup returns only a safe fallback for the requested mode', async () => {
  const result = await resolveTrackDeepLink(mixLink, true, async () => {
    throw new Error('detalhe privado da conexão');
  }, () => true);
  assert.deepEqual(result, { kind: 'track-unavailable', screen: 'dj' });
});

test('an incoming track keeps its requested bank and pad when resolved', async () => {
  const result = await resolveTrackDeepLink(sampleLink, true, async id => id === 'song-1' ? track : null, () => true);
  assert.deepEqual(result, { kind: 'pads-sample', track, bank: 2, pad: 15 });
});

test('ignores a late track lookup after a new link or route change', async () => {
  let current = true;
  const result = await resolveTrackDeepLink(mixLink, true, async () => {
    current = false;
    return track;
  }, () => current);

  assert.equal(result, null);
});

test('sarau://dj/load carries the Vitrola song id and optional deck', () => {
  assert.deepEqual(parseDeepLink('sarau://dj/load?song=abc123'), { kind: 'dj-load', songId: 'abc123', deck: null });
  assert.deepEqual(parseDeepLink('sarau://dj/load?song=tr-9&deck=b'), { kind: 'dj-load', songId: 'tr-9', deck: 1 });
  assert.deepEqual(parseDeepLink(buildDjLoadLink('xyz', 'a')), { kind: 'dj-load', songId: 'xyz', deck: 0 });
  assert.deepEqual(parseDeepLink('sarau:///dj/load?song=s1'), { kind: 'dj-load', songId: 's1', deck: null });
});

test('sarau://pads/sample maps bank letter and 1-based pad', () => {
  assert.deepEqual(parseDeepLink('sarau://pads/sample?song=s1'), { kind: 'pads-sample', songId: 's1', bank: null, pad: null });
  assert.deepEqual(parseDeepLink('sarau://pads/sample?song=s1&bank=c&pad=16'), { kind: 'pads-sample', songId: 's1', bank: 2, pad: 15 });
  assert.deepEqual(parseDeepLink('sarau://pads/sample?song=s1&bank=Z&pad=17'), { kind: 'pads-sample', songId: 's1', bank: null, pad: null });
});

test('rejects bad ids, other schemes and credentials', () => {
  assert.equal(parseDeepLink('sarau://dj/load'), null);
  assert.equal(parseDeepLink('sarau://dj/load?song=' + encodeURIComponent('../../etc')), null);
  assert.equal(parseDeepLink('sarau://dj/load?song=a%20b'), null);
  assert.equal(parseDeepLink('vitrola://dj/load?song=x'), null);
  assert.equal(parseDeepLink('https://evil.example/dj/load?song=x'), null);
  assert.equal(parseDeepLink('sarau://user:pw@dj/load?song=x'), null);
  assert.equal(parseDeepLink('not a url'), null);
  assert.equal(parseDeepLink(''), null);
  assert.equal(parseDeepLink('sarau://dj/explode'), null);
});

test('screen links and pairing links', () => {
  assert.deepEqual(parseDeepLink('sarau://pads'), { kind: 'open', screen: 'pads' });
  assert.deepEqual(parseDeepLink('sarau://estudio'), { kind: 'open', screen: 'studio' });
  assert.deepEqual(parseDeepLink('sarau://ajustes'), { kind: 'open', screen: 'settings' });
  const pair = 'sarau://pair?v=2&name=Casa&pair=00112233445566778899aabbccddeeff&url=https%3A%2F%2Fhost.example.org%3A8560';
  assert.deepEqual(parseDeepLink(pair), { kind: 'pair', uri: pair });
});
