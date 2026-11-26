import { useCallback, useEffect, useRef, useState } from 'react';
import { useEngine } from '../../engine';
import { previewKey, type InstrumentEngineApi, type PreviewState } from '../../engine/types';
import { mergePage, previewWindow, trackKey } from '../../library/browser-model';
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
  nextCursor: string | null;
  loadingMore: boolean;
  moreError?: string;
};

const message = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;

/**
 * Lista paginada por cursor. Recarrega quando `key` muda (com `debounceMs` para a busca),
 * ignora respostas antigas e junta páginas sem repetir itens.
 */
export function usePagedTracks(key: string | null, load: (cursor?: string) => Promise<LibraryTrackPage>, debounceMs = 0) {
  const loader = useRef(load);
  loader.current = load;
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<PagedState & { key: string | null }>({ key: null, tracks: [], status: 'loading', nextCursor: null, loadingMore: false });
  const token = useRef(0);

  useEffect(() => {
    if (key === null) return;
    const id = ++token.current;
    setState({ key, tracks: [], status: 'loading', nextCursor: null, loadingMore: false });
    const timer = setTimeout(() => {
      loader.current().then(page => {
        if (id === token.current) setState({ key, tracks: page.tracks, status: 'ready', nextCursor: page.nextCursor, loadingMore: false });
      }, (error: unknown) => {
        if (id === token.current) setState({ key, tracks: [], status: 'error', error: message(error, 'Não foi possível carregar.'), nextCursor: null, loadingMore: false });
      });
    }, debounceMs);
    return () => clearTimeout(timer);
  }, [key, attempt, debounceMs]);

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

  const retry = useCallback(() => setAttempt(value => value + 1), []);
  const current: PagedState = state.key === key ? state : { tracks: [], status: 'loading', nextCursor: null, loadingMore: false };
  return { ...current, loadMore, retry };
}

/** Carrega um valor assíncrono uma vez por `key`, com tentar de novo. */
export function useAsync<T>(key: string | null, load: () => Promise<T>) {
  const loader = useRef(load);
  loader.current = load;
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{ key: string | null; value?: T; error?: string; loading: boolean }>({ key: null, loading: true });
  useEffect(() => {
    if (key === null) return;
    let live = true;
    setState(current => ({ key, value: current.key === key ? current.value : undefined, loading: true }));
    loader.current().then(value => { if (live) setState({ key, value, loading: false }); },
      (error: unknown) => { if (live) setState({ key, loading: false, error: message(error, 'Não foi possível carregar.') }); });
    return () => { live = false; };
  }, [key, attempt]);
  const retry = useCallback(() => setAttempt(value => value + 1), []);
  const current = state.key === key ? state : { key, loading: true, value: undefined, error: undefined };
  return { value: current.value, error: current.error, loading: current.loading, retry };
}
