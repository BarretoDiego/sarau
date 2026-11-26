import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { confirmationCode, formatCode } from './code.ts';
import { describeManualUrl, parseInvite } from './invite.ts';
import { classifyHostname, classifyRouteUrl, sortRoutesByPreference, usableRoutes } from './routes.ts';

const sha256 = async (data: Uint8Array) => new Uint8Array(createHash('sha256').update(data).digest());
const FP = 'a'.repeat(64);
const SECRET = '00112233445566778899aabbccddeeff';

test('confirmation code matches the mandatory vector 625877', async () => {
  assert.equal(await confirmationCode(SECRET, '0123456789abcdef', sha256), '625877');
  assert.equal(formatCode('625877'), '625 877');
  await assert.rejects(confirmationCode('zz', 'n', sha256));
});

test('route classification: any real domain is system TLS, LAN/CGNAT/.local need a pin', () => {
  assert.equal(classifyHostname('homelab.tail1234.ts.net'), 'tailscale');
  assert.equal(classifyHostname('homelab.mesh.example.org', 'mesh.example.org'), 'mesh-custom');
  // Headscale domain without a known suffix is still a valid public-DNS route with system TLS
  const headscale = classifyRouteUrl('https://sarau.mesh.example.org:8560');
  assert.equal(headscale.kind, 'public');
  assert.equal(headscale.policy, 'system-tls');
  assert.equal(classifyRouteUrl('https://homelab.tailabcd.ts.net:8475').policy, 'system-tls');
  for (const host of ['192.168.1.20', '10.0.0.2', '172.20.1.1', '100.101.102.103', 'nas.local', '169.254.1.1', '[fd12::1]', '[fe80::1]', '127.0.0.1']) {
    const route = classifyRouteUrl(`https://${host}:8560`);
    assert.equal(route.policy, 'pinned-lan-fingerprint', host);
    assert.equal(route.requiresFingerprint, true, host);
  }
  assert.equal(classifyHostname('100.128.0.1'), 'public');
  assert.throws(() => classifyRouteUrl('http://homelab.tail1234.ts.net'));
});

test('routes sort mesh → LAN → own domain and unusable pinned routes are dropped', () => {
  const routes = sortRoutesByPreference(['https://music.example.com', 'https://192.168.0.5:8560', 'https://box.tail99.ts.net:8560']);
  assert.deepEqual(routes.map(route => route.kind), ['tailscale', 'lan-rfc1918', 'public']);
  assert.deepEqual(usableRoutes(routes, FP, false).map(route => route.kind), ['tailscale', 'public']);
  assert.deepEqual(usableRoutes(routes, FP, true).map(route => route.kind), ['tailscale', 'lan-rfc1918', 'public']);
});

test('suite v2 invite: parses, orders routes and refuses secrets/LAN without fp', () => {
  const ok = parseInvite(`sarau://pair?v=2&name=Casa&pair=${SECRET}&url=https%3A%2F%2F192.168.0.4%3A8560&url=https%3A%2F%2Fbox.tail1.ts.net%3A8560&fp=${FP}`);
  assert.ok(ok && ok.dialect === 'suite-v2');
  if (ok?.dialect !== 'suite-v2') return;
  assert.equal(ok.routes[0].kind, 'tailscale');
  assert.equal(ok.fp, FP);
  assert.equal(parseInvite(`sarau://pair?v=2&name=Casa&pair=${SECRET}&url=https%3A%2F%2F192.168.0.4%3A8560`), null);
  assert.equal(parseInvite(`sarau://pair?v=2&name=Casa&pair=${SECRET}&url=https%3A%2F%2Fa.example.org&token=abc`), null);
  assert.equal(parseInvite(`sarau://pair?v=1&name=Casa&pair=${SECRET}&url=https%3A%2F%2Fa.example.org`), null);
  assert.equal(parseInvite(`sarau://pair?v=2&name=Casa&pair=${SECRET}&url=http%3A%2F%2Fa.example.org`), null);
  assert.equal(parseInvite(`sarau://pair?v=2&name=Casa&pair=${SECRET}&url=https%3A%2F%2Fa.example.org%2F%3FapiKey%3Dx`), null);
});

test('Vitrola invites (native and web) use the Vitrola dialect', () => {
  const native = parseInvite(`vitrola://pair?v=2&pair=${SECRET}&server=https%3A%2F%2Fmusic.tail1.ts.net%3A8475&name=Vitrola`);
  assert.deepEqual(native, { dialect: 'vitrola', secret: SECRET, origin: 'https://music.tail1.ts.net:8475', name: 'Vitrola' });
  const web = parseInvite(`https://music.example.org/parear#v=2&pair=${SECRET}`);
  assert.equal(web?.dialect, 'vitrola');
  assert.equal(parseInvite(`vitrola://pair?v=2&pair=${SECRET}&server=http%3A%2F%2Fmusic.example.org`), null);
  assert.equal(parseInvite('https://music.example.org/'), null);
});

test('manual Avançado URL gets a scheme, custom port and its TLS policy', () => {
  const route = describeManualUrl('box.tail9.ts.net', '8560');
  assert.equal(route.url, 'https://box.tail9.ts.net:8560');
  assert.equal(route.policy, 'system-tls');
  assert.equal(describeManualUrl('https://192.168.1.9').policy, 'pinned-lan-fingerprint');
});

test('discovery probes canonical ports on candidate hosts, skips pinned routes and filters by app', async () => {
  const { candidateBaseUrls, discover } = await import('./discovery.ts');
  assert.deepEqual(candidateBaseUrls(['box.tail1.ts.net', 'https://lab.mesh.example.org:9443'], 'sarau'),
    ['https://box.tail1.ts.net:8560', 'https://lab.mesh.example.org:9443', 'https://lab.mesh.example.org:8560']);
  const asked: string[] = [];
  const fake = async (url: string) => {
    asked.push(url);
    if (url.startsWith('https://box.tail1.ts.net:8560')) return { ok: true, json: async () => ({ suite: 'selfstream', app: 'sarau', displayName: 'Sarau' }) };
    if (url.startsWith('https://box.tail1.ts.net:8475')) return { ok: true, json: async () => ({ suite: 'selfstream', app: 'vitrola' }) };
    return { ok: false, json: async () => null };
  };
  const found = await discover(['box.tail1.ts.net', '192.168.0.10'], 'sarau', fake);
  assert.deepEqual(found.map(s => s.baseUrl), ['https://box.tail1.ts.net:8560']);
  assert.ok(!asked.some(url => url.includes('192.168.0.10')), 'LAN IP must not be probed without pinning');
  const vitrola = await discover(['box.tail1.ts.net'], 'vitrola', fake);
  assert.deepEqual(vitrola.map(s => s.manifest.app), ['vitrola']);
});
