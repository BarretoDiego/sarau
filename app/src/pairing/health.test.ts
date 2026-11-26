import assert from 'node:assert/strict';
import test from 'node:test';
import { checkServerHealth, healthLabel, healthUrl, SERVER_NAME } from './health.ts';

test('health URLs: /healthz on the Sarau server, the suite manifest on Vitrola', () => {
  assert.equal(healthUrl('https://homelab.tail1234.ts.net:8560/api', 'server'), 'https://homelab.tail1234.ts.net:8560/healthz');
  assert.equal(healthUrl('https://homelab.tail1234.ts.net:8475/paired', 'vitrola'), 'https://homelab.tail1234.ts.net:8475/.well-known/suite-service.json');
  assert.equal(healthUrl('nope', 'server'), null);
  assert.equal(SERVER_NAME, 'Servidor Sarau (Acervo)');
});

test('online with latency, offline on network error, unknown for pinned LAN routes (#26)', async () => {
  let clock = 1000;
  const now = () => clock;
  const seen: string[] = [];
  const online = await checkServerHealth('https://homelab.tail1234.ts.net:8560', 'server', async url => { seen.push(url); clock += 42; return { ok: true }; }, { now });
  assert.deepEqual(online, { status: 'online', latencyMs: 42, healthy: true });
  assert.deepEqual(seen, ['https://homelab.tail1234.ts.net:8560/healthz']);
  assert.equal(healthLabel(online), 'Online · 42 ms');
  const failing = await checkServerHealth('https://homelab.tail1234.ts.net:8560', 'server', async () => ({ ok: false, status: 503 }), { now });
  assert.equal(failing.status === 'online' && failing.healthy, false);
  const offline = await checkServerHealth('https://homelab.tail1234.ts.net:8560', 'server', async () => { throw new Error('ECONNREFUSED'); });
  assert.deepEqual(offline, { status: 'offline' });
  assert.equal(healthLabel(offline), 'Fora do ar');
  let called = false;
  const lan = await checkServerHealth('https://192.168.1.20:8560', 'server', async () => { called = true; return { ok: true }; });
  assert.deepEqual(lan, { status: 'unknown' });
  assert.equal(called, false);
});

test('a hung server times out as offline', async () => {
  const result = await checkServerHealth('https://homelab.tail1234.ts.net:8560', 'server', (_url, init) => new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
  }), { timeoutMs: 20 });
  assert.deepEqual(result, { status: 'offline' });
});
