import * as SecureStore from 'expo-secure-store';
import { parseSourcePrefs, type BrowserMode } from './browser-model';
import type { LibrarySourceId } from './types';

/** Última fonte escolhida em cada modo (preferência local, não é segredo). */
const KEY = 'sarau.library.sources.v1';
let cache: Partial<Record<BrowserMode, LibrarySourceId>> | null = null;
let loading: Promise<Partial<Record<BrowserMode, LibrarySourceId>>> | null = null;
let writes = Promise.resolve();

export function loadSourcePrefs() {
  if (cache) return Promise.resolve(cache);
  loading ??= SecureStore.getItemAsync(KEY).catch(() => null).then(raw => {
    cache = { ...parseSourcePrefs(raw), ...cache };
    return cache;
  });
  return loading;
}

export const cachedSourcePref = (mode: BrowserMode) => cache?.[mode];

export function saveSourcePref(mode: BrowserMode, source: LibrarySourceId) {
  if (source === 'demo' || cache?.[mode] === source) return;
  cache = { ...cache, [mode]: source };
  const snapshot = JSON.stringify(cache);
  writes = writes.then(() => SecureStore.setItemAsync(KEY, snapshot)).catch(() => {});
}
