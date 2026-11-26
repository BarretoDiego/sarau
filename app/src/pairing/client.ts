import { CryptoDigestAlgorithm, digest, getRandomBytesAsync } from 'expo-crypto';
import { fetch } from 'expo/fetch';
import { Platform } from 'react-native';
import { confirmationCode } from './code';
import type { PairInvite } from './invite';
import { usableRoutes } from './routes';

/**
 * Fluxo de pareamento (claim → código de 6 dígitos → aprovação no servidor → token → ack).
 * - `suite-v2`: `POST <rota>/v1/pair/claim`, polling `GET /v1/pair/claim/<id>`, ack (docs/pairing-protocol.md §4).
 * - `vitrola`: o mesmo fluxo nas rotas do Vitrola (`/api/pair/v1/claims`), igual ao app do Vitrola.
 *
 * Pinagem por `fp` (rotas LAN/IP) exige transporte nativo que ainda não existe neste app:
 * essas rotas ficam de fora e o usuário vê o motivo (mesh e domínio próprio funcionam).
 */
export const PINNING_AVAILABLE = false;

export class PairNetworkError extends Error {}

export type PairResult =
  | { dialect: 'suite-v2'; baseUrl: string; token: string; requestId: string; deviceId?: string; role?: string; fp?: string }
  | { dialect: 'vitrola'; origin: string; apiKey: string };

const hex = (data: Uint8Array) => Array.from(data, byte => byte.toString(16).padStart(2, '0')).join('');
const sha256 = async (data: Uint8Array) => new Uint8Array(await digest(CryptoDigestAlgorithm.SHA256, new Uint8Array(data)));

export function deviceName(): string {
  return Platform.OS === 'ios' ? (Platform.isPad ? 'iPad (Sarau)' : 'iPhone (Sarau)') : Platform.OS === 'android' ? 'Android (Sarau)' : 'Navegador (Sarau)';
}

async function call<T>(url: string, signal: AbortSignal, init: { method?: string; headers?: Record<string, string>; body?: object } = {}): Promise<{ status: number; data: T | null }> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  if (signal.aborted) stop();
  signal.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(stop, 8_000);
  try {
    const response = await fetch(url, {
      method: init.method ?? (init.body ? 'POST' : 'GET'),
      redirect: 'error',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', ...init.headers },
      body: init.body ? JSON.stringify(init.body) : undefined,
    }).catch(error => {
      if (signal.aborted) throw error;
      throw new PairNetworkError('Servidor sem resposta. Confira o Tailscale/Headscale e tente de novo.');
    });
    if (response.status >= 500) throw new PairNetworkError('Servidor indisponível. Tente de novo.');
    const data = (await response.json().catch(() => null)) as T | null;
    return { status: response.status, data };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('cancelado')); }, { once: true });
});

/**
 * Executa o pareamento. `onCode` recebe o código (já conferido localmente) para mostrar ao usuário
 * enquanto ele aprova no servidor. Lança erro em português se algo divergir.
 */
export async function pair(invite: PairInvite, onCode: (code: string) => void, signal: AbortSignal): Promise<PairResult> {
  // Pairing v2: nonce de 16 hex (8 bytes). O Vitrola envia 32 hex (16 bytes); mantemos o que ele usa.
  const nonce = hex(await getRandomBytesAsync(invite.dialect === 'vitrola' ? 16 : 8));
  const expected = await confirmationCode(invite.secret, nonce, sha256);
  const device = deviceName();

  if (invite.dialect === 'vitrola') {
    const base = `${invite.origin}/api/pair/v1/`;
    const headers = { 'X-Pair-Secret': invite.secret };
    const claim = await call<{ requestId?: string; code?: string; error?: string }>(base + 'claims', signal, { headers, body: { secret: invite.secret, device, nonce } });
    if (claim.status >= 400 || !claim.data) throw new Error(claim.data?.error ?? 'O Vitrola recusou o pareamento.');
    if (claim.data.code !== expected || !/^[a-f0-9]{24,32}$/.test(claim.data.requestId ?? '')) throw new Error('O código do servidor não confere. Pareamento cancelado.');
    onCode(expected);
    const id = claim.data.requestId!;
    const deadline = Date.now() + 124_000;
    while (Date.now() < deadline) {
      await sleep(1_500, signal);
      const status = await call<{ status?: string; key?: string }>(base + 'claims/' + id, signal, { headers }).catch(error => {
        if (error instanceof PairNetworkError) return null;
        throw error;
      });
      if (!status?.data || status.data.status === 'pending') continue;
      if (status.data.status === 'denied') throw new Error('O Vitrola recusou o pedido.');
      if (status.data.status === 'approved' && /^[a-f0-9]{64}$/.test(status.data.key ?? '')) {
        void call(base + 'claims/' + id + '/ack', new AbortController().signal, { headers, body: {} }).catch(() => {});
        return { dialect: 'vitrola', origin: invite.origin, apiKey: status.data.key! };
      }
      break;
    }
    throw new Error('O pedido venceu. Gere outro convite no Vitrola.');
  }

  const routes = usableRoutes(invite.routes, invite.fp, PINNING_AVAILABLE);
  if (routes.length === 0) throw new Error('Este convite só tem rotas de rede local com certificado próprio (fp). Use a rota da malha (Tailscale/Headscale) ou um domínio com HTTPS válido.');
  let lastError: Error = new PairNetworkError('Nenhuma rota respondeu.');
  for (const route of routes) {
    try {
      const claim = await call<{ requestId?: string; code?: string; expiresInSec?: number; error?: string; message?: string }>(
        `${route.url}/v1/pair/claim`, signal, { body: { secret: invite.secret, device, platform: Platform.OS, nonce } });
      if (claim.status >= 400 || !claim.data) throw new Error(claim.data?.message ?? claim.data?.error ?? 'O servidor recusou o pareamento.');
      if (claim.data.code !== expected || !claim.data.requestId) throw new Error('O código do servidor não confere. Pareamento cancelado.');
      onCode(expected);
      const id = claim.data.requestId;
      const headers = { 'X-Pair-Secret': invite.secret };
      const deadline = Date.now() + (claim.data.expiresInSec ?? 120) * 1000 + 4_000;
      while (Date.now() < deadline) {
        await sleep(1_500, signal);
        const status = await call<{ status?: string; token?: string; deviceId?: string; role?: string }>(`${route.url}/v1/pair/claim/${id}`, signal, { headers })
          .catch(error => {
            if (error instanceof PairNetworkError) return null;
            throw error;
          });
        if (!status?.data || status.data.status === 'pending') continue;
        if (status.data.status === 'denied') throw new Error('O servidor recusou o pedido.');
        if (status.data.status === 'expired') break;
        if (status.data.status === 'approved' && /^[a-f0-9]{64}$/i.test(status.data.token ?? '')) {
          return { dialect: 'suite-v2', baseUrl: route.url, token: status.data.token!, requestId: id, deviceId: status.data.deviceId, role: status.data.role, fp: invite.fp };
        }
      }
      throw new Error('O pedido venceu. Gere outro QR no servidor.');
    } catch (error) {
      if (signal.aborted || !(error instanceof PairNetworkError)) throw error;
      lastError = error;
    }
  }
  throw lastError;
}

/** Ack do Pairing v2: chamado DEPOIS de o token estar salvo no armazenamento seguro (o servidor apaga a cópia de reentrega). */
export function ackSuiteClaim(baseUrl: string, requestId: string, secret: string) {
  return call(`${baseUrl}/v1/pair/claim/${requestId}/ack`, new AbortController().signal, { headers: { 'X-Pair-Secret': secret }, body: {} }).catch(() => undefined);
}
