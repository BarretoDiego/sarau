/**
 * Falhas de rede do Vitrola e do servidor Sarau, classificadas para a mensagem e para a nova
 * tentativa. Só `unreachable` (nem chegou ao servidor) fala em malha; servidor lento ou ocupado
 * (ex.: enviando a faixa que acabou de entrar num deck) é passageiro e tenta de novo sozinho.
 */

export type FailureKind =
  /** Passou do tempo limite: o servidor recebeu, mas não respondeu a tempo. */
  | 'timeout'
  /** HTTP 408/425/429/5xx (menos 501): ocupado ou reiniciando. */
  | 'busy'
  /** A requisição nem saiu do aparelho ou não achou o servidor (rede, DNS, TLS, malha desligada). */
  | 'unreachable'
  /** HTTP 401/403 ou recusa do OpenSubsonic: precisa parear de novo. */
  | 'auth'
  /** Outro HTTP (404, 422…) ou resposta inválida: tentar de novo não resolve. */
  | 'other';

export function httpFailureKind(status: number): FailureKind {
  if (status === 401 || status === 403) return 'auth';
  if (status === 408 || status === 425 || status === 429 || (status >= 500 && status !== 501)) return 'busy';
  return 'other';
}

/** Passageiro: vale tentar de novo sozinho. `unreachable` também, uma vez (troca de rede, malha acordando). */
export const isTransient = (kind: FailureKind | undefined) => kind === 'timeout' || kind === 'busy' || kind === 'unreachable';

/** Erro com a classificação. Os clientes (`acervo.ts`, `opensubsonic.ts`) lançam subclasses dele. */
export class NetworkFailure extends Error {
  readonly kind: FailureKind;

  constructor(message: string, kind: FailureKind) {
    super(message);
    this.kind = kind;
  }
}

export const failureKindOf = (error: unknown): FailureKind | undefined =>
  error && typeof error === 'object' && 'kind' in error && typeof (error as { kind: unknown }).kind === 'string'
    ? (error as { kind: FailureKind }).kind : undefined;

/** O erro é passageiro (a tela pode tentar de novo sozinha). */
export const isTransientError = (error: unknown) => isTransient(failureKindOf(error));

/** Mensagem em pt-BR para cada tipo de falha do serviço (`Vitrola`, `servidor Sarau`). */
export function failureMessage(service: string, kind: FailureKind, status?: number): string {
  switch (kind) {
    case 'timeout': return `${service} demorou para responder; pode estar ocupado enviando um arquivo.`;
    case 'busy': return `${service} está ocupado agora${status ? ` (HTTP ${status})` : ''}.`;
    case 'unreachable': return `${service} não respondeu. Confira a conexão com a malha (Tailscale/Headscale).`;
    case 'auth': return `${service} recusou o acesso${status ? ` (HTTP ${status})` : ''}. Pareie de novo.`;
    default: return `${service} respondeu HTTP ${status ?? '?'}.`;
  }
}

/** Esperas entre as tentativas de uma requisição (curtas: a tela tem a própria nova tentativa). */
export const REQUEST_RETRY_DELAYS_MS = [700, 1800] as const;

export type RetryOptions = {
  delaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  /** `unreachable` tenta só uma vez a mais (se a malha está desligada, insistir só atrasa a mensagem). */
  shouldRetry?: (error: unknown, attempt: number) => boolean;
};

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export const defaultShouldRetry = (error: unknown, attempt: number) => {
  const kind = failureKindOf(error);
  return kind === 'unreachable' ? attempt === 0 : isTransient(kind);
};

/** Repete `run` nas falhas passageiras, com espera crescente. Só para leituras (GET). */
export async function withRetry<T>(run: (attempt: number) => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const delays = options.delaysMs ?? REQUEST_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? defaultSleep;
  const shouldRetry = options.shouldRetry ?? defaultShouldRetry;
  for (let attempt = 0; ; attempt++) {
    try {
      return await run(attempt);
    } catch (error) {
      if (attempt >= delays.length || !shouldRetry(error, attempt)) throw error;
      await sleep(delays[attempt]);
    }
  }
}

/** Espera da nova tentativa automática da tela (3 s, 6 s, 12 s, 24 s; depois para e mostra o botão). */
export function screenRetryDelay(attempt: number): number | null {
  return attempt < 4 ? 3000 * 2 ** attempt : null;
}
