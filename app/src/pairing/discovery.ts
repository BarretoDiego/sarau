import { isSuiteManifest, SUITE_MANIFEST_PATH, type SuiteManifest } from '../library/acervo.ts';
import { classifyRouteUrl, type RouteClassification } from './routes.ts';

/**
 * Descoberta na malha a partir do celular. O app não tem o CLI do Tailscale, então sonda
 * `GET /.well-known/suite-service.json` nas portas canônicas de hosts candidatos:
 * hosts de servidores já pareados, o host da malha do "Avançado" e, só no flavor `personal`,
 * `EXPO_PUBLIC_PERSONAL_MESH_HOSTS`. Nenhum sufixo de tailnet é presumido.
 */
export const DISCOVERY_PORTS = { vitrola: [8475, 8470], sarau: [8560] } as const;

export type DiscoveredService = { app: 'vitrola' | 'sarau'; baseUrl: string; manifest: SuiteManifest; route: RouteClassification; latencyMs: number };

type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

/** Monta as URLs base a sondar: para cada host, as portas canônicas (ou a porta explícita do host). */
export function candidateBaseUrls(hosts: readonly string[], app: 'vitrola' | 'sarau'): string[] {
  const out = new Set<string>();
  for (const raw of hosts) {
    try {
      const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
      if (url.protocol !== 'https:') continue;
      if (url.port) out.add(url.origin);
      for (const port of DISCOVERY_PORTS[app]) out.add(`https://${url.hostname}:${port}`);
    } catch {
      // ignora host malformado
    }
  }
  return [...out];
}

export async function discover(hosts: readonly string[], app: 'vitrola' | 'sarau', fetchImpl: FetchLike, timeoutMs = 2500): Promise<DiscoveredService[]> {
  const accepted = app === 'sarau' ? ['sarau', 'acervo'] : ['vitrola', 'discoteca'];
  const probes = candidateBaseUrls(hosts, app).map(async baseUrl => {
    const route = classifyRouteUrl(baseUrl);
    // Rotas que exigiriam pinagem (IP/LAN) não são sondadas sem transporte com pinagem.
    if (route.requiresFingerprint) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const started = Date.now();
    try {
      const response = await fetchImpl(baseUrl + SUITE_MANIFEST_PATH, { signal: controller.signal });
      if (!response.ok) return null;
      const body = await response.json();
      if (!isSuiteManifest(body, accepted)) return null;
      return { app, baseUrl, manifest: body, route, latencyMs: Date.now() - started } satisfies DiscoveredService;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  });
  const found = (await Promise.all(probes)).filter((item): item is DiscoveredService => item !== null);
  return found.sort((a, b) => a.route.priority - b.route.priority || a.latencyMs - b.latencyMs);
}
