/**
 * Classificação de rota e política TLS por rota do Pairing v2 (docs/pairing-protocol.md §3).
 * Porta em TS puro (sem `node:net`/`node:crypto`) de `packages/suite-kit/pairing-v2/tls.ts`
 * para rodar no React Native. Manter em sincronia com o kit até o kit publicar um build RN.
 *
 * - Qualquer domínio HTTPS válido (Tailscale `*.ts.net`, Headscale/MagicDNS próprio, domínio público):
 *   `system-tls` (cadeia + hostname do SO), sem `fp`. Nunca há hardcode de sufixo de tailnet: o
 *   `*.ts.net` só é reconhecido como "tailscale" para ordenar; a política é a mesma de qualquer domínio.
 * - IP privado/LAN/`.local`/link-local/CGNAT `100.64/10`/ULA/loopback: `pinned-lan-fingerprint` (exige `fp`).
 */

export type RouteKind =
  | 'tailscale' | 'mesh-custom' | 'public'
  | 'lan-rfc1918' | 'lan-mdns' | 'lan-link-local' | 'lan-cgnat' | 'lan-ula' | 'loopback';

export type TlsPolicy = 'system-tls' | 'pinned-lan-fingerprint';

export type RouteClassification = {
  url: string;
  hostname: string;
  port: number;
  kind: RouteKind;
  policy: TlsPolicy;
  requiresFingerprint: boolean;
  /** Menor = preferida: mesh (1) → LAN (2) → domínio próprio/público (3). */
  priority: number;
};

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export const isValidFingerprintHex = (fp: string | null | undefined): fp is string => typeof fp === 'string' && SHA256_HEX_RE.test(fp);

export function normalizeFingerprint(fp: string): string | null {
  const cleaned = fp.replace(/[:\s-]/g, '').toLowerCase();
  return SHA256_HEX_RE.test(cleaned) ? cleaned : null;
}

function isIPv4(host: string): boolean {
  const parts = host.split('.');
  return parts.length === 4 && parts.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

function isIPv6(host: string): boolean {
  const bare = host.split('%')[0];
  return bare.includes(':') && /^[0-9a-f:.]+$/i.test(bare);
}

function classifyIPv4(ip: string): RouteKind {
  const [a, b] = ip.split('.').map(Number);
  if (a === 127 || a === 0) return 'loopback';
  if (a === 10) return 'lan-rfc1918';
  if (a === 172 && b >= 16 && b <= 31) return 'lan-rfc1918';
  if (a === 192 && b === 168) return 'lan-rfc1918';
  if (a === 169 && b === 254) return 'lan-link-local';
  if (a === 100 && b >= 64 && b <= 127) return 'lan-cgnat';
  return 'public';
}

function classifyIPv6(raw: string): RouteKind {
  const ip = raw.split('%')[0].toLowerCase();
  if (ip === '::1' || ip === '::' || ip === '0:0:0:0:0:0:0:1') return 'loopback';
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (mapped && isIPv4(mapped[1])) return classifyIPv4(mapped[1]);
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (hexMapped) {
    const hi = parseInt(hexMapped[1], 16);
    const lo = parseInt(hexMapped[2], 16);
    return classifyIPv4(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
  }
  if (ip.startsWith('::')) return 'public';
  const first = parseInt(ip.split(':')[0], 16);
  if (first >= 0xfe80 && first <= 0xfebf) return 'lan-link-local';
  if (first >= 0xfc00 && first <= 0xfdff) return 'lan-ula';
  return 'public';
}

export function classifyHostname(rawHostname: string, meshDnsSuffix?: string): RouteKind {
  const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) throw new Error('Hostname vazio na URL de pareamento');
  if (host === 'localhost' || host.endsWith('.localhost')) return 'loopback';
  if (host.endsWith('.local')) return 'lan-mdns';
  if (isIPv4(host)) return classifyIPv4(host);
  if (isIPv6(host)) return classifyIPv6(host);
  if (host.endsWith('.ts.net')) return 'tailscale';
  const suffix = meshDnsSuffix?.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  if (suffix && (host === suffix || host.endsWith(`.${suffix}`))) return 'mesh-custom';
  return 'public';
}

const PRIORITY: Record<RouteKind, number> = {
  tailscale: 1, 'mesh-custom': 1,
  'lan-rfc1918': 2, 'lan-mdns': 2, 'lan-link-local': 2, 'lan-cgnat': 2, 'lan-ula': 2, loopback: 2,
  public: 3,
};

export function classifyRouteUrl(rawUrl: string, meshDnsSuffix?: string): RouteClassification {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`URL inválida: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:') throw new Error(`O pareamento exige HTTPS (recebido ${parsed.protocol})`);
  if (parsed.username || parsed.password) throw new Error('A URL não pode conter usuário ou senha.');
  const kind = classifyHostname(parsed.hostname, meshDnsSuffix);
  const requiresFingerprint = kind !== 'tailscale' && kind !== 'mesh-custom' && kind !== 'public';
  return {
    url: parsed.origin,
    hostname: parsed.hostname.toLowerCase().replace(/^\[|\]$/g, ''),
    port: parsed.port ? Number(parsed.port) : 443,
    kind,
    policy: requiresFingerprint ? 'pinned-lan-fingerprint' : 'system-tls',
    requiresFingerprint,
    priority: PRIORITY[kind],
  };
}

/** Ordem canônica: mesh → LAN → domínio próprio, preservando a ordem relativa do QR. */
export function sortRoutesByPreference(urls: readonly string[], meshDnsSuffix?: string): RouteClassification[] {
  return urls
    .map((url, index) => ({ route: classifyRouteUrl(url, meshDnsSuffix), index }))
    .sort((a, b) => a.route.priority - b.route.priority || a.index - b.index)
    .map(item => item.route);
}

/**
 * Rotas que este build consegue usar agora. Rotas que exigem pinagem só entram quando há um
 * `fp` válido E o transporte com pinagem existe (módulo nativo — ainda não presente no RN puro).
 */
export function usableRoutes(routes: RouteClassification[], fp: string | undefined, pinningAvailable: boolean): RouteClassification[] {
  return routes.filter(route => !route.requiresFingerprint || (pinningAvailable && isValidFingerprintHex(fp)));
}
