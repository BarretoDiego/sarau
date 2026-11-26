import { SUITE_MANIFEST_PATH } from '../library/acervo.ts';
import { classifyRouteUrl } from './routes.ts';

/**
 * Estado de um servidor pareado em Conexões (achado #26): o app pinga o servidor e mostra
 * "Online"/"Fora do ar". O Servidor Sarau (Acervo) responde `GET /healthz` sem autenticação;
 * o Vitrola responde o manifesto da suíte. Qualquer resposta HTTP conta como alcançável; erro de
 * rede ou tempo esgotado conta como fora do ar. Rotas de rede local que exigem pinagem TLS não são
 * sondadas por `fetch` (o certificado não passaria) e ficam como `unknown`.
 */
export type ServerHealth =
  | { status: 'checking' }
  | { status: 'online'; latencyMs: number; healthy: boolean }
  | { status: 'offline' }
  | { status: 'unknown' };

type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status?: number }>;

export function healthUrl(baseUrl: string, app: 'server' | 'vitrola'): string | null {
  try {
    const origin = new URL(baseUrl).origin;
    return app === 'server' ? `${origin}/healthz` : `${origin}${SUITE_MANIFEST_PATH}`;
  } catch {
    return null;
  }
}

export async function checkServerHealth(baseUrl: string, app: 'server' | 'vitrola', fetchImpl: FetchLike, options: { timeoutMs?: number; now?: () => number } = {}): Promise<ServerHealth> {
  const url = healthUrl(baseUrl, app);
  if (!url) return { status: 'unknown' };
  try {
    if (classifyRouteUrl(new URL(url).origin).requiresFingerprint) return { status: 'unknown' };
  } catch {
    return { status: 'unknown' };
  }
  const now = options.now ?? Date.now;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 4000);
  const started = now();
  try {
    const response = await fetchImpl(url, { signal: controller.signal });
    return { status: 'online', latencyMs: Math.max(0, now() - started), healthy: response.ok };
  } catch {
    return { status: 'offline' };
  } finally {
    clearTimeout(timer);
  }
}

/** Texto curto do estado, para a linha do servidor. */
export function healthLabel(health: ServerHealth): string {
  switch (health.status) {
    case 'checking': return 'Verificando…';
    case 'online': return health.healthy ? `Online · ${Math.round(health.latencyMs)} ms` : 'Online, com erro no servidor';
    case 'offline': return 'Fora do ar';
    case 'unknown': return 'Rede local, sem verificação';
  }
}

/** Nome único dos servidores do Sarau nas telas (achado #26). */
export const SERVER_NAME = 'Servidor Sarau (Acervo)';
