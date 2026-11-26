import { File, Paths } from 'expo-file-system';
import { useEffect, useMemo, useState } from 'react';
import { useEngine } from '../../engine';
import { loadNativeModule } from '../../engine/native-engine';
import type { TrackSource } from '../../engine/types';
import { createAcervoClient } from '../../library/acervo';
import { InstrumentCache, type CacheIndexStore, type InstrumentCacheClient } from '../../library/instrument-cache';
import { useLibrary } from '../../library/provider';
import { demoDownloader, demoInstrumentClient } from './demo-instruments';
import { SoundController, type AcervoAccess, type SoundState } from './sound-controller';

/** Arquivo JSON nos documentos do app (preferências e índices pequenos; nada de credenciais). */
function jsonFileStore(name: string): CacheIndexStore {
  const file = () => new File(Paths.document, name);
  return {
    async load() {
      const target = file();
      return target.exists ? target.text() : null;
    },
    async save(value: string) {
      const target = file();
      if (!target.exists) target.create({ intermediates: true });
      await target.write(value);
    },
  };
}

function fileExists(path: string) {
  if (path.startsWith('demo')) return true;
  try {
    return new File(path.startsWith('file://') ? path : `file://${path}`).exists;
  } catch {
    return false;
  }
}

const offlineClient: InstrumentCacheClient = {
  listInstruments: () => Promise.reject(new Error('Pareie o servidor Sarau para ver os instrumentos do Acervo.')),
  instrumentZones: () => Promise.reject(new Error('Pareie o servidor Sarau para baixar este instrumento.')),
  blobUrl: () => '',
  headers: () => ({}),
};

/**
 * Seletor de Som: um `SoundController` por sessão de servidor. Sem servidor pareado, o que já
 * está no aparelho continua tocável (o índice do cache guarda as zonas e os caminhos).
 */
export function useInstrumentSounds(kitReady: boolean) {
  const engine = useEngine();
  const library = useLibrary();
  const server = library.server;
  const native = useMemo(() => engine.kind === 'native' ? loadNativeModule() : null, [engine]);
  const access: AcervoAccess = library.demo || !native ? 'demo' : server ? 'paired' : 'unpaired';
  const controller = useMemo(() => {
    const client: InstrumentCacheClient | null = access === 'demo' ? demoInstrumentClient
      : server ? createAcervoClient({ baseUrl: server.baseUrl, token: server.token }) : null;
    const download = access === 'demo' || !native ? demoDownloader : native.downloadToCache.bind(native);
    const cache = new InstrumentCache({
      client: client ?? offlineClient, download, store: jsonFileStore(access === 'demo' ? 'sarau-instrument-cache-demo.json' : 'sarau-instrument-cache.json'),
      exists: fileExists,
    });
    const resolveLocal = async (source: TrackSource): Promise<string | null> => {
      if (source.kind === 'file') return source.path;
      if (source.kind === 'demo') return access === 'demo' ? `demo:${source.id}` : null;
      if (!native) return `demo:${source.cacheKey}`;
      return native.downloadToCache(source.url, source.headers ?? {}, source.cacheKey);
    };
    return new SoundController({
      engine, cache, client, access, resolveLocal, exists: fileExists,
      prefsStore: jsonFileStore('sarau-instrument-sounds.json'),
      catalogStore: jsonFileStore(access === 'demo' ? 'sarau-acervo-instruments-demo.json' : 'sarau-acervo-instruments.json'),
    });
  }, [access, engine, native, server]);
  const [state, setState] = useState<SoundState>(() => controller.getState());

  useEffect(() => {
    setState(controller.getState());
    const unsubscribe = controller.subscribe(setState);
    void controller.init().then(() => controller.refreshCatalog());
    return () => { unsubscribe(); controller.dispose(); };
  }, [controller]);

  useEffect(() => {
    if (kitReady && state.loaded) void controller.applySaved();
    // Uma vez por kit pronto e controlador; trocar de som depois é explícito.
  }, [controller, kitReady, state.loaded]);

  return { controller, state };
}

export type InstrumentSounds = ReturnType<typeof useInstrumentSounds>;
