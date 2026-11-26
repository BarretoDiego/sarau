import { classifyRouteUrl, isValidFingerprintHex, sortRoutesByPreference, type RouteClassification } from './routes.ts';

/**
 * Convites de pareamento aceitos pelo Sarau.
 *
 * 1. **Suite Pairing v2** (servidor Sarau / Acervo e qualquer servidor da suite):
 *    `sarau://pair?v=2&name=…&pair=<32 hex>&url=<https>[&url=…][&fp=<sha256>]` — claim em `POST <url>/v1/pair/claim`.
 * 2. **Convite do Vitrola** (exatamente o que o app do Vitrola aceita hoje):
 *    `vitrola://pair?v=2&pair=…&server=https://…&name=…`, `discoteca://parear?…` ou
 *    `https://host/parear#v=2&pair=…` — claim em `POST <origin>/api/pair/v1/claims`, que devolve a
 *    chave OpenSubsonic (`apiKey`) do aparelho para `<origin>/paired`.
 *
 * O QR nunca carrega token: parâmetros de credencial fazem o convite ser recusado.
 */
export type PairInvite =
  | { dialect: 'suite-v2'; scheme: string; name: string; secret: string; routes: RouteClassification[]; fp?: string }
  | { dialect: 'vitrola'; name: string; secret: string; origin: string };

const FORBIDDEN = new Set(['token', 'mastertoken', 'master_token', 'apikey', 'api_key', 'password', 'passwd', 'authorization', 'auth', 'secret']);
const SECRET_RE = /^[0-9a-f]{32}$/;

export function parseInvite(raw: string, meshDnsSuffix?: string): PairInvite | null {
  let link: URL;
  try {
    link = new URL(raw.trim());
  } catch {
    return null;
  }
  if (link.username || link.password) return null;
  const scheme = link.protocol.replace(/:$/, '').toLowerCase();

  // Vitrola (convite nativo ou link https com fragmento)
  const vitrolaNative = (scheme === 'vitrola' || scheme === 'discoteca') && (link.hostname === 'pair' || link.hostname === 'parear')
    && link.searchParams.has('server');
  const vitrolaWeb = scheme === 'https' && (link.pathname === '/parear' || link.pathname === '/pair') && !link.search;
  if (vitrolaNative || vitrolaWeb) {
    const terms = vitrolaNative ? link.searchParams : new URLSearchParams(link.hash.slice(1));
    const secret = (terms.get('pair') ?? '').toLowerCase();
    const version = terms.get('v');
    if ((version !== '1' && version !== '2') || !/^[a-f0-9]{32,64}$/.test(secret)) return null;
    try {
      const server = vitrolaNative ? new URL(terms.get('server') ?? '') : new URL(link.origin);
      if (server.protocol !== 'https:' || server.username || server.password || server.pathname !== '/' || server.search || server.hash) return null;
      return { dialect: 'vitrola', secret, origin: server.origin, name: terms.get('name')?.trim().slice(0, 64) || server.hostname };
    } catch {
      return null;
    }
  }

  // Suite Pairing v2
  if (link.hostname !== 'pair') return null;
  for (const key of link.searchParams.keys()) if (FORBIDDEN.has(key.toLowerCase())) return null;
  if (link.searchParams.get('v') !== '2') return null;
  const name = link.searchParams.get('name')?.trim().slice(0, 64);
  const secret = (link.searchParams.get('pair') ?? '').trim().toLowerCase();
  const urls = link.searchParams.getAll('url');
  const fp = link.searchParams.get('fp')?.trim().toLowerCase() || undefined;
  if (!name || !SECRET_RE.test(secret) || urls.length === 0 || urls.some(url => !url.startsWith('https://'))) return null;
  if (fp !== undefined && !isValidFingerprintHex(fp)) return null;
  try {
    for (const url of urls) {
      const parsed = new URL(url);
      for (const key of parsed.searchParams.keys()) if (FORBIDDEN.has(key.toLowerCase())) return null;
    }
    const routes = sortRoutesByPreference(urls, meshDnsSuffix);
    if (routes.some(route => route.requiresFingerprint) && !fp) return null;
    return { dialect: 'suite-v2', scheme, name, secret, routes, fp };
  } catch {
    return null;
  }
}

/** Valida a URL manual do "Avançado" e devolve a classificação (para mostrar a política TLS). */
export function describeManualUrl(raw: string, port?: string): RouteClassification {
  const withScheme = /^https?:\/\//i.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`;
  const url = new URL(withScheme);
  if (port && /^\d{1,5}$/.test(port)) url.port = port;
  return classifyRouteUrl(url.toString());
}
