import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAcervoClient } from './acervo.ts';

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
