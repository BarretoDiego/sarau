import { useCallback, useEffect, useRef, useState } from 'react';
import { useEngine } from '../../engine';
import { previewKey, type InstrumentEngineApi, type PreviewState } from '../../engine/types';
import { mergePage, previewWindow, trackKey } from '../../library/browser-model';
import { isTransientError, screenRetryDelay } from '../../library/net-errors';
import { useLibrary } from '../../library/provider';
import type { LibraryTrack, LibraryTrackPage } from '../../library/types';
import type { PreviewStatus } from './parts';

type PreviewApi = Partial<Pick<InstrumentEngineApi, 'previewPlay' | 'previewStop' | 'subscribePreview' | 'getPreview'>>;

/**
 * Prévia ("ouvir") pelo motor. Para quando o navegador desmonta (sheet fechado) ou um destino é
 * escolhido. Sem `previewPlay` no motor, `available` é falso e a linha não oferece prévia.
 */
export function useLibraryPreview() {
  const engine = useEngine() as unknown as PreviewApi;
  const library = useLibrary();
  const [engineState, setEngineState] = useState<PreviewState>(() => engine.getPreview?.() ?? null);
  const [mine, setMine] = useState<{ track: string; key: string } | null>(null);
  const mineRef = useRef<{ track: string; key: string; started: boolean } | null>(null);

  // Fim natural, erro ou outra prévia: quando a nossa já tinha começado e o motor mudou, a linha para.
  useEffect(() => engine.subscribePreview?.(next => {
    setEngineState(next);
    const current = mineRef.current;
    if (!current) return;
    if (next?.key === current.key) current.started = true;
    else if (current.started) {
      mineRef.current = null;
      setMine(null);
    }
  }), [engine]);

  const stop = useCallback(() => {
    if (!mineRef.current) return;
    engine.previewStop?.();
    mineRef.current = null;
    setMine(null);
  }, [engine]);

  useEffect(() => () => {
    if (mineRef.current) engine.previewStop?.();
    mineRef.current = null;
  }, [engine]);

  const toggle = useCallback((track: LibraryTrack) => {
    const id = trackKey(track);
    if (mineRef.current?.track === id) return stop();
    const source = library.previewSource(track);
    const next = { track: id, key: previewKey(source) };
    mineRef.current = { ...next, started: false };
    setMine(next);
    engine.previewPlay?.(source, previewWindow(track));
  }, [engine, library, stop]);

  const subscribed = !!engine.subscribePreview;
  const statusOf = useCallback((track: LibraryTrack): PreviewStatus => {
    if (!mine || mine.track !== trackKey(track)) return 'idle';
    if (!subscribed) return 'playing';
    return engineState?.key === mine.key ? (engineState.loading ? 'loading' : 'playing') : 'loading';
  }, [mine, subscribed, engineState]);

  return { available: !!engine.previewPlay, toggle, stop, statusOf, active: mine?.track ?? null };
}

export type PagedState = {
  tracks: LibraryTrack[];
  status: 'loading' | 'ready' | 'error';
  error?: string;
  /** Falha passageira (servidor ocupado, tempo esgotado): a tela tenta de novo sozinha. */
  retrying?: boolean;
  nextCursor: string | null;
  loadingMore: boolean;
  moreError?: string;
  /** Contagem por tipo da busca atual (Acervo), quando o servidor manda. */
  counts?: LibraryTrackPage['counts'];
  /** Como o servidor entendeu a busca (palavras + faixa de BPM). */
  interpreted?: LibraryTrackPage['interpreted'];
};

const message = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;

/**
 * Nova tentativa automática nas falhas passageiras, com espera crescente (3 s, 6 s, 12 s, 24 s).
 * Zera quando a chave muda, quando carrega e no "Tentar de novo" manual.
 */
function useAutoRetry(key: string | null) {
  const [attempt, setAttempt] = useState(0);
  const count = useRef(0);
  const lastKey = useRef(key);
  if (lastKey.current !== key) {
    lastKey.current = key;
    count.current = 0;
  }
  /** Agenda a próxima tentativa se o erro for passageiro; devolve o cancelamento (ou null). */
  const schedule = useCallback((error: unknown): (() => void) | null => {
    const delay = isTransientError(error) ? screenRetryDelay(count.current) : null;
    if (delay === null) return null;
    const timer = setTimeout(() => {
      count.current += 1;
      setAttempt(value => value + 1);
    }, delay);
    return () => clearTimeout(timer);
  }, []);
  const succeeded = useCallback(() => { count.current = 0; }, []);
  const retry = useCallback(() => {
    count.current = 0;
    setAttempt(value => value + 1);
  }, []);
  return { attempt, schedule, succeeded, retry };
}

/**
 * Lista paginada por cursor. Recarrega quando `key` muda (com `debounceMs` para a busca),
 * ignora respostas antigas, junta páginas sem repetir itens e tenta de novo sozinha nas falhas
 * passageiras (sem piscar o esqueleto entre as tentativas).
 */
export function usePagedTracks(key: string | null, load: (cursor?: string) => Promise<LibraryTrackPage>, debounceMs = 0) {
  const loader = useRef(load);
  loader.current = load;
  const { attempt, schedule, succeeded, retry } = useAutoRetry(key);
  const [state, setState] = useState<PagedState & { key: string | null }>({ key: null, tracks: [], status: 'loading', nextCursor: null, loadingMore: false });
  const token = useRef(0);

  useEffect(() => {
    if (key === null) return;
    const id = ++token.current;
    let cancelRetry: (() => void) | null = null;
    setState(current => current.key === key && current.retrying ? current
      : { key, tracks: [], status: 'loading', nextCursor: null, loadingMore: false });
    const timer = setTimeout(() => {
      loader.current().then(page => {
        if (id !== token.current) return;
        succeeded();
        setState({ key, tracks: page.tracks, status: 'ready', nextCursor: page.nextCursor, loadingMore: false, counts: page.counts, interpreted: page.interpreted });
      }, (error: unknown) => {
        if (id !== token.current) return;
        cancelRetry = schedule(error);
        setState({ key, tracks: [], status: 'error', error: message(error, 'Não foi possível carregar.'), retrying: !!cancelRetry, nextCursor: null, loadingMore: false });
      });
    }, debounceMs);
    return () => {
      clearTimeout(timer);
      cancelRetry?.();
    };
  }, [key, attempt, debounceMs, schedule, succeeded]);

  const loadMore = useCallback(() => {
    const cursor = state.nextCursor;
    if (!cursor || state.loadingMore || state.status !== 'ready') return;
    const id = token.current;
    setState(current => ({ ...current, loadingMore: true, moreError: undefined }));
    loader.current(cursor).then(page => {
      if (id !== token.current) return;
      setState(current => ({ ...current, ...mergePage(current, page, cursor), loadingMore: false }));
    }, (error: unknown) => {
      if (id !== token.current) return;
      setState(current => ({ ...current, loadingMore: false, moreError: message(error, 'Não foi possível carregar mais.') }));
    });
  }, [state.nextCursor, state.loadingMore, state.status]);

  const current: PagedState = state.key === key ? state : { tracks: [], status: 'loading', nextCursor: null, loadingMore: false };
  return { ...current, loadMore, retry };
}

/** Carrega um valor assíncrono uma vez por `key`, com tentar de novo (automático nas falhas passageiras). */
export function useAsync<T>(key: string | null, load: () => Promise<T>) {
  const loader = useRef(load);
  loader.current = load;
  const { attempt, schedule, succeeded, retry } = useAutoRetry(key);
  const [state, setState] = useState<{ key: string | null; value?: T; error?: string; retrying?: boolean; loading: boolean }>({ key: null, loading: true });
  useEffect(() => {
    if (key === null) return;
    let live = true;
    let cancelRetry: (() => void) | null = null;
    setState(current => current.key === key && current.retrying ? current
      : { key, value: current.key === key ? current.value : undefined, loading: true });
    loader.current().then(value => {
      if (!live) return;
      succeeded();
      setState({ key, value, loading: false });
    }, (error: unknown) => {
      if (!live) return;
      cancelRetry = schedule(error);
      setState({ key, loading: false, error: message(error, 'Não foi possível carregar.'), retrying: !!cancelRetry });
    });
    return () => {
      live = false;
      cancelRetry?.();
    };
  }, [key, attempt, schedule, succeeded]);
  const current = state.key === key ? state : { key, loading: true, value: undefined, error: undefined, retrying: false };
  return { value: current.value, error: current.error, retrying: !!current.retrying, loading: current.loading, retry };
}
