/**
 * Gravação do master sobre o módulo nativo (`recordStart` / `recordStop`; eventos
 * `recordStarted`, `recordStopped`, `recordFailed`). O motor grava; aqui só ficam o nome do
 * arquivo, as promessas e o estado observável.
 */
import type { InstrumentNativeModule } from './instrument-api.ts';
import type { RecordingEngineApi, RecordingResult, RecordingState } from './types.ts';
import { recordingFileName } from './types.ts';

export type RecordingCommand = { type: 'recordStart'; path: string; format: 'wav' } | { type: 'recordStop' };
export type RecordingEvent =
  | { type: 'recordStarted'; path: string }
  | { type: 'recordStopped'; path: string; durationSecs: number; bytes: number }
  | { type: 'recordFailed'; message: string };

const START_TIMEOUT_MS = 10_000;
const STOP_TIMEOUT_MS = 30_000;

type Waiter<T> = { resolve(value: T): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> };

export type RecordingApiOptions = {
  /** Pasta `recordings` (caminho absoluto, sem `file://`); criada antes de cada gravação. */
  recordingsDir: () => string;
  now?: () => Date;
  onError?: (message: string) => void;
};

export function createNativeRecordingApi(mod: InstrumentNativeModule, options: RecordingApiOptions): RecordingEngineApi & { dispose(): void } {
  const now = options.now ?? (() => new Date());
  const onError = options.onError ?? (message => console.warn(`[sarau-engine] ${message}`));
  const listeners = new Set<(state: RecordingState) => void>();
  let state: RecordingState = null;
  let starting: (Waiter<{ path: string }> & { path: string }) | null = null;
  let stopping: Waiter<RecordingResult> | null = null;

  const set = (next: RecordingState) => {
    state = next;
    listeners.forEach(listener => listener(state));
  };
  const settle = <T>(waiter: Waiter<T> | null, fn: (w: Waiter<T>) => void) => {
    if (!waiter) return;
    clearTimeout(waiter.timer);
    fn(waiter);
  };

  const handle = (event: RecordingEvent) => {
    switch (event.type) {
      case 'recordStarted': {
        const waiter = starting;
        starting = null;
        set({ startedAt: Date.now(), path: event.path });
        settle(waiter, w => w.resolve({ path: event.path }));
        return;
      }
      case 'recordStopped': {
        const waiter = stopping;
        stopping = null;
        set(null);
        settle(waiter, w => w.resolve({ path: event.path, durationSecs: event.durationSecs, bytes: event.bytes }));
        return;
      }
      case 'recordFailed': {
        const error = new Error(event.message || 'A gravação falhou.');
        const start = starting;
        const stop = stopping;
        starting = null;
        stopping = null;
        set(null);
        settle(start, w => w.reject(error));
        settle(stop, w => w.reject(error));
        if (!start && !stop) onError(`recording failed: ${event.message}`);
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
      if (state || starting) return Promise.reject(new Error('Já existe uma gravação em curso.'));
      let dir: string;
      try { dir = options.recordingsDir(); } catch { return Promise.reject(new Error('Não foi possível criar a pasta de gravações.')); }
      const path = `${dir.replace(/\/+$/, '')}/${recordingFileName(label, now())}`;
      const command: RecordingCommand = { type: 'recordStart', path, format: 'wav' };
      const code = mod.command(JSON.stringify(command), -1);
      if (code < 0) return Promise.reject(new Error(`O motor recusou a gravação: ${mod.lastError()}`));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (starting?.path !== path) return;
          starting = null;
          reject(new Error('O motor não confirmou o início da gravação.'));
        }, START_TIMEOUT_MS);
        starting = { resolve, reject, timer, path };
      });
    },
    stopRecording() {
      if (stopping) return Promise.reject(new Error('A gravação já está terminando.'));
      if (!state && !starting) return Promise.reject(new Error('Nenhuma gravação em curso.'));
      const command: RecordingCommand = { type: 'recordStop' };
      const code = mod.command(JSON.stringify(command), -1);
      if (code < 0) return Promise.reject(new Error(`O motor recusou parar a gravação: ${mod.lastError()}`));
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          stopping = null;
          reject(new Error('O motor não confirmou o fim da gravação.'));
        }, STOP_TIMEOUT_MS);
        stopping = { resolve, reject, timer };
      });
    },
    getRecording: () => state,
    subscribeRecording(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    dispose() {
      subscription.remove();
      listeners.clear();
      settle(starting, w => w.reject(new Error('Motor encerrado.')));
      settle(stopping, w => w.reject(new Error('Motor encerrado.')));
      starting = null;
      stopping = null;
    },
  };
}
