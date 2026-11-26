import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AcervoHttpError, createAcervoClient } from './acervo.ts';
import { failureMessage, httpFailureKind, isTransientError, screenRetryDelay, withRetry } from './net-errors.ts';
import { createSubsonicClient, SubsonicError } from './opensubsonic.ts';

const noWait = { delaysMs: [1, 1], sleep: async () => {} };
const conn = { baseUrl: 'https://vitrola.example.org/paired', auth: { kind: 'apiKey' as const, apiKey: 'k' } };
const okSongs = { ok: true, status: 200, json: async () => ({ 'subsonic-response': { status: 'ok', song: { id: 's', title: 'S' } } }) };

test('HTTP statuses map to busy, auth or other', () => {
  assert.deepEqual([503, 502, 429, 408, 500, 501, 404, 401, 403].map(httpFailureKind),
    ['busy', 'busy', 'busy', 'busy', 'busy', 'other', 'other', 'auth', 'auth']);
});

test('only an unreachable server blames the mesh', () => {
  assert.match(failureMessage('O Vitrola', 'unreachable'), /malha/);
  for (const kind of ['timeout', 'busy', 'auth', 'other'] as const) assert.doesNotMatch(failureMessage('O Vitrola', kind, 503), /malha/);
  assert.match(failureMessage('O Vitrola', 'busy', 503), /ocupado.*HTTP 503/);
});

test('a busy Vitrola is retried and recovers without an error', async () => {
  const statuses = [503, 502];
  const client = createSubsonicClient(conn, async () => {
    const status = statuses.shift();
    return status ? { ok: false, status, json: async () => ({}) } : okSongs;
  }, noWait);
  assert.equal((await client.song('s')).id, 's');
  assert.equal(statuses.length, 0);
});

test('a timeout is reported as slow, not as a mesh problem, after the retries', async () => {
  let calls = 0;
  const client = createSubsonicClient(conn, (_url, init) => {
    calls++;
    return new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted https://x?apiKey=k'))));
  }, { ...noWait, timeoutMs: 5 });
  await assert.rejects(client.song('s'), (error: unknown) => error instanceof SubsonicError && error.kind === 'timeout'
    && /demorou/.test(error.message) && !/malha|apiKey/.test(error.message));
  assert.equal(calls, 3);
});

test('an unreachable server is retried once and then blames the mesh', async () => {
  let calls = 0;
  const client = createAcervoClient({ baseUrl: 'https://acervo.example.org', token: 't' }, async () => {
    calls++;
    throw new TypeError('Network request failed');
  }, noWait);
  await assert.rejects(client.packs(), (error: unknown) => error instanceof AcervoHttpError && error.kind === 'unreachable'
    && error.status === 0 && /malha/.test(error.message));
  assert.equal(calls, 2);
  assert.ok(isTransientError(new AcervoHttpError('x', 503)));
  assert.ok(!isTransientError(new AcervoHttpError('x', 404)));
});

test('client errors are not retried', async () => {
  let calls = 0;
  const client = createAcervoClient({ baseUrl: 'https://acervo.example.org', token: 't' }, async () => {
    calls++;
    return { ok: false, status: 404, json: async () => ({}) };
  }, noWait);
  await assert.rejects(client.instrumentZones('x'), (error: unknown) => error instanceof AcervoHttpError && error.status === 404);
  assert.equal(calls, 1);
});

test('withRetry and the screen backoff grow and stop', async () => {
  const waits: number[] = [];
  let attempts = 0;
  const value = await withRetry(async () => {
    if (attempts++ < 2) throw Object.assign(new Error('busy'), { kind: 'busy' });
    return 'ok';
  }, { delaysMs: [10, 20], sleep: async ms => { waits.push(ms); } });
  assert.equal(value, 'ok');
  assert.deepEqual(waits, [10, 20]);
  assert.deepEqual([0, 1, 2, 3, 4].map(screenRetryDelay), [3000, 6000, 12000, 24000, null]);
});
