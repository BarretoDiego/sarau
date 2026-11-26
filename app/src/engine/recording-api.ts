/**
 * Gravação do master sobre o módulo nativo (`recordStart` / `recordStop`; eventos
 * `recordStarted`, `recordStopped`, `recordFailed`). O motor grava; aqui só ficam o nome do
 * arquivo, as promessas e o estado observável.
 *
 * Cada gravação é identificada pelo job que `recordStart` devolve (e pelo caminho, único por
 * gravação): um evento atrasado de um writer antigo nunca mexe no estado de uma gravação nova.
 */
import type { InstrumentNativeModule } from './instrument-api.ts';
import type { RecordingEnded, RecordingEngineApi, RecordingResult, RecordingState } from './types.ts';
import { recordingFileName } from './types.ts';

export type RecordingCommand = { type: 'recordStart'; path: string; format: 'wav' } | { type: 'recordStop' };
export type RecordingEvent =
  | { type: 'recordStarted'; job?: number; path: string }
  | {
    type: 'recordStopped'; job?: number; path: string; durationSecs: number; bytes: number;
    overruns?: number; limitReached?: boolean; reason?: string;
  }
  | { type: 'recordFailed'; job?: number; path?: string; message: string; durationSecs?: number; reason?: string };

const START_TIMEOUT_MS = 10_000;
const STOP_TIMEOUT_MS = 30_000;

type Waiter<T> = { resolve(value: T): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> };
type Take = { job: number | null; path: string; label: string };

export type RecordingApiOptions = {
  /** Pasta `recordings` (caminho absoluto, sem `file://`); criada antes de cada gravação. */
  recordingsDir: () => string;
  now?: () => Date;
  onError?: (message: string) => void;
};

/** O evento é desta gravação? Pelo job quando os dois o têm; senão pelo caminho. */
function sameTake(event: { job?: number; path?: string }, take: Take): boolean {
  // Sem job nem caminho (contrato antigo): vale para a gravação pendente.
  if (event.job === undefined && event.path === undefined) return true;
  if (typeof event.job === 'number' && take.job !== null) return event.job === take.job;
  return event.path === take.path;
}

function resultOf(event: Extract<RecordingEvent, { type: 'recordStopped' }>): RecordingResult {
  return {
    path: event.path, durationSecs: event.durationSecs, bytes: event.bytes,
    overruns: Math.max(0, event.overruns ?? 0), limitReached: event.limitReached === true,
  };
}

export function createNativeRecordingApi(mod: InstrumentNativeModule, options: RecordingApiOptions): RecordingEngineApi & { dispose(): void } {
  const now = options.now ?? (() => new Date());
  const onError = options.onError ?? (message => console.warn(`[sarau-engine] ${message}`));
  const listeners = new Set<(state: RecordingState) => void>();
  const endedListeners = new Set<(ended: RecordingEnded) => void>();
  let state: RecordingState = null;
  /** A gravação que o motor tem ativa (desde que `recordStart` foi aceito até o evento final). */
  let current: Take | null = null;
  let starting: (Waiter<{ path: string }> & { take: Take }) | null = null;
  let stopping: (Waiter<RecordingResult> & { take: Take }) | null = null;

  const set = (next: RecordingState) => {
    state = next;
    listeners.forEach(listener => listener(state));
  };
  const settle = <T>(waiter: Waiter<T> | null, fn: (w: Waiter<T>) => void) => {
    if (!waiter) return;
    clearTimeout(waiter.timer);
    fn(waiter);
  };
  /** A gravação `take` acabou: libera o estado (se ainda for a atual). */
  const release = (take: Take) => {
    if (current !== take) return;
    current = null;
    set(null);
  };
  const ended = (notice: RecordingEnded) => endedListeners.forEach(listener => listener(notice));

  const handle = (event: RecordingEvent) => {
    switch (event.type) {
      case 'recordStarted': {
        const waiter = starting;
        if (!waiter || !sameTake(event, waiter.take)) return;
        starting = null;
        current = waiter.take;
        set({ startedAt: Date.now(), path: waiter.take.path, label: waiter.take.label });
        settle(waiter, w => w.resolve({ path: waiter.take.path }));
        return;
      }
      case 'recordStopped': {
        const result = resultOf(event);
        if (stopping && sameTake(event, stopping.take)) {
          const waiter = stopping;
          stopping = null;
          release(waiter.take);
          settle(waiter, w => w.resolve(result));
          return;
        }
        const take = current ?? starting?.take;
        if (!take || !sameTake(event, take)) return;
        // Terminou sem ninguém pedir: limite do WAV, app em segundo plano ou motor.
        if (starting?.take === take) {
          const waiter = starting;
          starting = null;
          settle(waiter, w => w.reject(new Error('A gravação terminou antes de começar.')));
        }
        release(take);
        const reason = event.reason === 'background' ? 'background' : result.limitReached || event.reason === 'limit' ? 'limit' : 'engine';
        ended({ reason, label: take.label, result });
        return;
      }
      case 'recordFailed': {
        const error = new Error(event.message || 'A gravação falhou.');
        const start = starting && sameTake(event, starting.take) ? starting : null;
        const stop = stopping && sameTake(event, stopping.take) ? stopping : null;
        const take = start?.take ?? stop?.take ?? (current && sameTake(event, current) ? current : null);
        if (!take) return;
        if (start) starting = null;
        if (stop) stopping = null;
        release(take);
        settle(start, w => w.reject(error));
        settle(stop, w => w.reject(error));
        if (!start && !stop) {
          onError(`recording failed: ${event.message}`);
          ended({ reason: 'failed', label: take.label, path: take.path, durationSecs: event.durationSecs ?? 0, message: error.message });
        }
        return;
      }
    }
  };

  const subscription = mod.addListener('onEngineEvent', ({ json }) => {
    let event: { type?: string };
    try { event = JSON.parse(json) as { type?: string }; } catch { return; }
    if (event.type === 'recordStarted' || event.type === 'recordStopped' || event.type === 'recordFailed') handle(event as RecordingEvent);
  });

  return {
    startRecording(label = 'master') {
      if (current || starting) return Promise.reject(new Error('Já existe uma gravação em curso.'));
      if (stopping) return Promise.reject(new Error('A gravação anterior ainda está terminando.'));
      let dir: string;
      try { dir = options.recordingsDir(); } catch { return Promise.reject(new Error('Não foi possível criar a pasta de gravações.')); }
      const take: Take = { job: null, path: `${dir.replace(/\/+$/, '')}/${recordingFileName(label, now())}`, label };
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (starting?.take !== take) return;
          starting = null;
          reject(new Error('O motor não confirmou o início da gravação.'));
        }, START_TIMEOUT_MS);
        // Registrado antes do comando: `recordStarted` é enfileirado antes de ele voltar.
        starting = { resolve, reject, timer, take };
        const command: RecordingCommand = { type: 'recordStart', path: take.path, format: 'wav' };
        const code = mod.command(JSON.stringify(command), -1);
        if (code < 0) {
          if (starting?.take === take) starting = null;
          clearTimeout(timer);
          reject(new Error(`O motor recusou a gravação: ${mod.lastError()}`));
          return;
        }
        take.job = code;
      });
    },
    stopRecording(path?: string) {
      if (stopping) return Promise.reject(new Error('A gravação já está terminando.'));
      const take = current ?? starting?.take;
      if (!take) return Promise.reject(new Error('Nenhuma gravação em curso.'));
      if (path !== undefined && take.path !== path) return Promise.reject(new Error('A gravação em curso é outra.'));
      const command: RecordingCommand = { type: 'recordStop' };
      const code = mod.command(JSON.stringify(command), -1);
      if (code < 0) return Promise.reject(new Error(`O motor recusou parar a gravação: ${mod.lastError()}`));
      if (starting?.take === take) {
        // Parada antes da confirmação: o início vale (o arquivo existe) e o fim vem a seguir.
        const waiter = starting;
        starting = null;
        current = take;
        set({ startedAt: Date.now(), path: take.path, label: take.label });
        settle(waiter, w => w.resolve({ path: take.path }));
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (stopping?.take !== take) return;
          stopping = null;
          // O motor aceitou parar: não deixa a interface presa em "gravando".
          release(take);
          reject(new Error('O motor não confirmou o fim da gravação.'));
        }, STOP_TIMEOUT_MS);
        stopping = { resolve, reject, timer, take };
      });
    },
    getRecording: () => state,
    subscribeRecording(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    subscribeRecordingEnded(listener) {
      endedListeners.add(listener);
      return () => { endedListeners.delete(listener); };
    },
    dispose() {
      subscription.remove();
      listeners.clear();
      endedListeners.clear();
      settle(starting, w => w.reject(new Error('Motor encerrado.')));
      settle(stopping, w => w.reject(new Error('Motor encerrado.')));
      starting = null;
      stopping = null;
      current = null;
    },
  };
}
