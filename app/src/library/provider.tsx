import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { DEMO_MODE } from '../config/env';
import type { TrackSource } from '../engine/types';
import { connectionStore, type SarauServerConnection, type VitrolaConnection } from '../pairing/store';
import { createAcervoClient, type AcervoItem, type AcervoPack } from './acervo';
import { camelotOf, keyName, parseCamelot } from './keys';
import { acervoItemQuery, SOURCE_TITLES, vitrolaSections, type AcervoFilters, type VitrolaSection } from './browser-model';
import { DEMO_TRACKS, demoCrates } from './demo-library';
import {
  coverArtUrl, createSubsonicClient, originalFileUrl, previewStreamUrl, songCacheKey,
  type SubsonicAlbum, type SubsonicConnection, type SubsonicPlaylist, type SubsonicSong,
} from './opensubsonic';
import type { LibraryCollection, LibraryItemFilter, LibrarySourceId, LibraryTrack, LibraryTrackPage } from './types';

type Browse = LibraryTrackPage & { collections: LibraryCollection[]; collectionError?: string; trackError?: string };
export type AcervoItemsInput = { query?: string; pack?: string; filters: AcervoFilters; samplesOnly?: boolean; cursor?: string };

type LibraryContextValue = {
  demo: boolean;
  ready: boolean;
  vitrola: VitrolaConnection | null;
  server: SarauServerConnection | null;
  meshHost: string | null;
  /** Fontes remotas pareadas (`demo` no modo demonstração). */
  sources: LibrarySourceId[];
  /** Este aparelho pode enviar sons ao Acervo (só aparelhos do dono). */
  canImport: boolean;
  saveVitrola: (value: VitrolaConnection | null) => Promise<void>;
  saveServer: (value: SarauServerConnection | null) => Promise<void>;
  saveMeshHost: (value: string | null) => Promise<void>;
  /** Tela inicial do Vitrola: Recentes, Aleatórias, Álbuns, Playlists. */
  vitrolaHome: () => Promise<VitrolaSection[]>;
  vitrolaRandom: () => Promise<LibraryTrack[]>;
  /** Busca de faixas no Vitrola (search3), paginada por cursor. */
  vitrolaSearch: (query: string, cursor?: string) => Promise<LibraryTrackPage & { albums: LibraryCollection[] }>;
  /** Packs do Acervo (com contagem por tipo); guardados enquanto a conexão não muda. */
  acervoPacks: (refresh?: boolean) => Promise<LibraryCollection[]>;
  /** Itens do Acervo com busca, pack, tipo, BPM e tom; paginado por cursor. */
  acervoItems: (input: AcervoItemsInput) => Promise<LibraryTrackPage>;
  browse: (source: LibrarySourceId, cursor?: string, filter?: LibraryItemFilter) => Promise<Browse>;
  collectionTracks: (source: LibrarySourceId, collection: LibraryCollection, cursor?: string, filter?: LibraryItemFilter) => Promise<LibraryTrackPage>;
  search: (source: LibrarySourceId, query: string, cursor?: string, filter?: LibraryItemFilter, collection?: LibraryCollection) => Promise<LibraryTrackPage>;
  /** Resolve uma faixa do Vitrola pelo id (deep links `sarau://dj/load?song=`). */
  songById: (songId: string) => Promise<LibraryTrack | null>;
  /** Descreve a faixa para o motor (URL do ORIGINAL lossless + metadados). */
  trackSource: (track: LibraryTrack) => TrackSource;
  /** Origem leve para a prévia (Vitrola transcodificado; o resto igual a `trackSource`). */
  previewSource: (track: LibraryTrack) => TrackSource;
};

const LibraryContext = createContext<LibraryContextValue | null>(null);

function subsonicConnection(v: VitrolaConnection): SubsonicConnection {
  return { baseUrl: v.baseUrl, auth: v.auth, clientName: 'Sarau' };
}

function fromSong(song: SubsonicSong, connection: SubsonicConnection): LibraryTrack {
  const coverSeed = song.coverArt ?? song.albumId ?? [song.album, song.artist, song.title].filter(Boolean).join('|');
  return {
    id: song.id, source: 'vitrola', title: song.title, artist: song.artist, album: song.album,
    durationSecs: song.duration, bpm: song.bpm || undefined, coverSeed, fileFormat: song.suffix,
    coverUrl: song.coverArt ? coverArtUrl(connection, song.coverArt, 300) : undefined,
  };
}

const fromAlbum = (album: SubsonicAlbum, connection: SubsonicConnection): LibraryCollection => ({
  id: album.id, title: album.name, subtitle: [album.artist, album.year].filter(Boolean).join(' · ') || undefined,
  coverSeed: album.coverArt ?? album.id, coverUrl: album.coverArt ? coverArtUrl(connection, album.coverArt, 300) : undefined,
  kind: 'album', itemCount: album.songCount,
});

const fromPlaylist = (playlist: SubsonicPlaylist, connection: SubsonicConnection): LibraryCollection => ({
  id: playlist.id, title: playlist.name, subtitle: `${playlist.songCount ?? 0} faixas`, coverSeed: playlist.coverArt ?? playlist.id,
  coverUrl: playlist.coverArt ? coverArtUrl(connection, playlist.coverArt, 300) : undefined, kind: 'playlist', itemCount: playlist.songCount,
});

function fromPack(pack: AcervoPack): LibraryCollection {
  const license = typeof pack.license === 'string' ? pack.license : pack.license?.id;
  const attribution = typeof pack.license === 'object' ? pack.license.attribution ?? undefined : undefined;
  return {
    id: pack.id, title: pack.name, subtitle: pack.author ?? undefined, author: pack.author ?? undefined, license, attribution,
    coverSeed: pack.id, kind: 'pack', itemCount: pack.itemCount, countsByType: pack.countsByType ?? pack.counts,
  };
}

function fromAcervo(item: AcervoItem, packNames: ReadonlyMap<string, string>): LibraryTrack {
  const known = ['sample', 'loop', 'kit', 'instrument', 'preset', 'ir', 'midi', 'kontakt'] as const;
  const itemType = (known as readonly string[]).includes(item.type) ? item.type as LibraryTrack['itemType'] : undefined;
  const packName = item.packId ? packNames.get(item.packId) : undefined;
  return {
    id: item.id, source: 'acervo', title: item.name, itemType, packId: item.packId, packName,
    album: packName, tags: item.tags, fileFormat: item.format?.container ?? undefined, contentHash: item.sha256, bytes: item.size,
    durationSecs: item.format?.durationMs ? item.format.durationMs / 1000 : undefined,
    bpm: item.analysis?.bpm ?? undefined,
    ...acervoKey(item),
    coverSeed: item.packId ?? item.id,
  };
}

/** Camelot + nome em pt-BR (`8A`, `Lá menor`) do que o Acervo mandou; nada quando ele não mandou tom. */
function acervoKey(item: AcervoItem): Pick<LibraryTrack, 'key' | 'keyName'> {
  const analysis = item.analysis;
  const parsed = analysis?.key ? { tonic: analysis.key, scale: analysis.scale ?? 'major' } : parseCamelot(analysis?.camelot);
  const camelot = analysis?.camelot || (parsed ? camelotOf(parsed.tonic, parsed.scale) : '');
  const name = parsed ? keyName(parsed.tonic, parsed.scale) : '';
  return { ...(camelot ? { key: camelot } : {}), ...(name ? { keyName: name } : {}) };
}

const fold = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const matches = (track: LibraryTrack, query: string) =>
  fold(`${track.title} ${track.artist ?? ''} ${track.album ?? ''}`).includes(fold(query.trim()));
const emptyPage: LibraryTrackPage = { tracks: [], nextCursor: null };
const settle = <T,>(promise: Promise<T>) => promise.then(
  value => ({ status: 'fulfilled' as const, value }),
  (reason: unknown) => ({ status: 'rejected' as const, reason }),
);

export function LibraryProvider({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(DEMO_MODE);
  const [vitrola, setVitrola] = useState<VitrolaConnection | null>(null);
  const [server, setServer] = useState<SarauServerConnection | null>(null);
  const [meshHost, setMeshHost] = useState<string | null>(null);

  useEffect(() => {
    if (DEMO_MODE) return;
    let live = true;
    void Promise.all([connectionStore.loadVitrola(), connectionStore.loadServer(), connectionStore.loadMeshHost()]).then(([v, s, h]) => {
      if (!live) return;
      setVitrola(v);
      setServer(s);
      setMeshHost(h);
      setReady(true);
    });
    return () => { live = false; };
  }, []);

  const subsonic = useMemo(() => (vitrola ? subsonicConnection(vitrola) : null), [vitrola]);
  const subsonicClient = useMemo(() => (subsonic ? createSubsonicClient(subsonic) : null), [subsonic]);
  const acervo = useMemo(() => (server ? createAcervoClient({ baseUrl: server.baseUrl, token: server.token }) : null), [server]);
  const packCache = useRef<{ client: unknown; packs: Promise<LibraryCollection[]>; names: Map<string, string> } | null>(null);

  const sources = useMemo<LibrarySourceId[]>(() => {
    if (DEMO_MODE) return ['demo'];
    const list: LibrarySourceId[] = [];
    if (vitrola) list.push('vitrola');
    if (server) list.push('acervo');
    return list;
  }, [vitrola, server]);

  const acervoPacks = useCallback(async (refresh = false) => {
    if (!acervo) return [];
    if (refresh || packCache.current?.client !== acervo) {
      const names = new Map<string, string>();
      const packs = acervo.allPacks().then(list => {
        const collections = list.map(fromPack);
        for (const pack of collections) names.set(pack.id, pack.title);
        return collections;
      });
      packCache.current = { client: acervo, packs, names };
      packs.catch(() => { if (packCache.current?.packs === packs) packCache.current = null; });
    }
    return packCache.current!.packs;
  }, [acervo]);

  const acervoItems = useCallback(async (input: AcervoItemsInput): Promise<LibraryTrackPage> => {
    if (!acervo) return emptyPage;
    // Os nomes dos packs completam a linha de cada som; a falha deles não bloqueia a busca.
    const [page] = await Promise.all([acervo.items(acervoItemQuery(input)), acervoPacks().catch(() => [])]);
    const names = packCache.current?.names ?? new Map<string, string>();
    const echo = page.query;
    return {
      tracks: page.items.map(item => fromAcervo(item, names)), nextCursor: page.nextCursor, counts: page.counts,
      interpreted: echo ? {
        text: echo.text ?? '', strict: !!echo.strict,
        ...(typeof echo.bpmMin === 'number' ? { bpmMin: echo.bpmMin } : {}), ...(typeof echo.bpmMax === 'number' ? { bpmMax: echo.bpmMax } : {}),
      } : undefined,
    };
  }, [acervo, acervoPacks]);

  const vitrolaRandom = useCallback(async () => {
    if (!subsonicClient || !subsonic) return [];
    return (await subsonicClient.randomSongs(24)).map(song => fromSong(song, subsonic));
  }, [subsonicClient, subsonic]);

  const vitrolaHome = useCallback(async (): Promise<VitrolaSection[]> => {
    if (!subsonicClient || !subsonic) return [];
    const albums = settle(subsonicClient.albums('newest', 24));
    const recent = albums.then(async result => {
      if (result.status === 'rejected') throw result.reason;
      return (await subsonicClient.recentSongs(result.value)).map(song => fromSong(song, subsonic));
    });
    const [recentResult, randomResult, albumResult, playlistResult] = await Promise.all([
      settle(recent),
      settle(vitrolaRandom()),
      albums.then(result => result.status === 'fulfilled'
        ? { status: 'fulfilled' as const, value: result.value.map(album => fromAlbum(album, subsonic)) } : result),
      settle(subsonicClient.playlists().then(list => list.map(playlist => fromPlaylist(playlist, subsonic)))),
    ]);
    return vitrolaSections({ recent: recentResult, random: randomResult, albums: albumResult, playlists: playlistResult });
  }, [subsonicClient, subsonic, vitrolaRandom]);

  const vitrolaSearch = useCallback(async (query: string, cursor?: string) => {
    if (!subsonicClient || !subsonic) return { ...emptyPage, albums: [] };
    const { songs, albums, nextCursor } = await subsonicClient.search(query, cursor);
    return { tracks: songs.map(song => fromSong(song, subsonic)), albums: albums.map(album => fromAlbum(album, subsonic)), nextCursor };
  }, [subsonicClient, subsonic]);

  const collectionTracks = useCallback(async (source: LibrarySourceId, collection: LibraryCollection, cursor?: string, filter?: LibraryItemFilter): Promise<LibraryTrackPage> => {
    if (source === 'vitrola' && subsonicClient && subsonic) {
      const songs = collection.kind === 'playlist'
        ? (await subsonicClient.playlist(collection.id)).entry ?? []
        : (await subsonicClient.album(collection.id)).song ?? [];
      return { tracks: songs.map(song => fromSong(song, subsonic)), nextCursor: null };
    }
    if (source === 'acervo') return acervoItems({ pack: collection.id, cursor, filters: { chip: filter ?? 'all', bpm: 'any', key: 'any' } });
    if (source !== 'demo' || !DEMO_MODE) return emptyPage;
    const crate = demoCrates(DEMO_TRACKS).find(c => c.id === collection.id);
    return { tracks: crate ? DEMO_TRACKS.filter(track => crate.trackIds.includes(track.id)) : DEMO_TRACKS, nextCursor: null };
  }, [subsonicClient, subsonic, acervoItems]);

  const browse = useCallback(async (source: LibrarySourceId, cursor?: string, filter?: LibraryItemFilter): Promise<Browse> => {
    if (source === 'demo' && DEMO_MODE) return { collections: demoCrates(DEMO_TRACKS), tracks: DEMO_TRACKS, nextCursor: null };
    if (source === 'acervo' && acervo) {
      const [packs, page] = await Promise.all([cursor ? [] : acervoPacks(), acervoItems({ cursor, filters: { chip: filter ?? 'all', bpm: 'any', key: 'any' } })]);
      return { collections: packs, ...page };
    }
    if (source === 'vitrola' && subsonicClient) {
      const sections = await vitrolaHome();
      return {
        collections: sections.flatMap(section => section.kind === 'collections' ? section.collections : []),
        tracks: sections.flatMap(section => section.kind === 'tracks' ? section.tracks : []),
        nextCursor: null,
      };
    }
    return { collections: [], ...emptyPage };
  }, [acervo, acervoPacks, acervoItems, subsonicClient, vitrolaHome]);

  const search = useCallback(async (source: LibrarySourceId, query: string, cursor?: string, filter?: LibraryItemFilter, collection?: LibraryCollection): Promise<LibraryTrackPage> => {
    if (!query.trim()) return collection ? collectionTracks(source, collection, cursor, filter) : browse(source, cursor, filter);
    if (source === 'acervo') return acervoItems({ query, cursor, pack: collection?.id, filters: { chip: filter ?? 'all', bpm: 'any', key: 'any' } });
    if (collection) {
      const { tracks } = await collectionTracks(source, collection);
      return { tracks: tracks.filter(track => matches(track, query)), nextCursor: null };
    }
    if (source === 'vitrola') return vitrolaSearch(query, cursor);
    return { tracks: source === 'demo' && DEMO_MODE ? DEMO_TRACKS.filter(track => matches(track, query)) : [], nextCursor: null };
  }, [browse, collectionTracks, acervoItems, vitrolaSearch]);

  const songById = useCallback(async (songId: string) => {
    if (subsonicClient && subsonic) {
      try {
        return fromSong(await subsonicClient.song(songId), subsonic);
      } catch {
        return null;
      }
    }
    if (!DEMO_MODE) return null;
    // No modo demonstração, usa uma faixa sintética estável para o id.
    return DEMO_TRACKS.find(track => track.id === songId) ?? DEMO_TRACKS[Math.abs([...songId].reduce((h, c) => h * 31 + c.charCodeAt(0), 7)) % DEMO_TRACKS.length];
  }, [subsonicClient, subsonic]);

  const trackSource = useCallback((track: LibraryTrack): TrackSource => {
    const meta = { title: track.title, artist: track.artist, album: track.album, durationSecs: track.durationSecs, bpm: track.bpm, key: track.key, coverSeed: track.coverSeed, coverUrl: track.coverUrl };
    if (track.source === 'device' && track.localUri) return { kind: 'file', path: track.localUri, meta };
    if (track.source === 'vitrola' && subsonic) {
      return { kind: 'url', url: originalFileUrl(subsonic, track.id), cacheKey: songCacheKey(subsonic, track.id), meta };
    }
    if (track.source === 'acervo' && acervo) {
      const url = acervo.previewUrl(track.id);
      const version = track.contentHash ? `:${track.contentHash}` : '';
      return { kind: 'url', url, headers: acervo.headers(), cacheKey: `acervo:${new URL(url).origin}:${track.id}${version}`, meta };
    }
    return { kind: 'demo', id: track.id, meta };
  }, [subsonic, acervo]);

  const previewSource = useCallback((track: LibraryTrack): TrackSource => {
    const source = trackSource(track);
    if (track.source !== 'vitrola' || !subsonic || source.kind !== 'url') return source;
    return { ...source, url: previewStreamUrl(subsonic, track.id), cacheKey: `preview:${songCacheKey(subsonic, track.id)}` };
  }, [trackSource, subsonic]);

  const value = useMemo<LibraryContextValue>(() => ({
    demo: DEMO_MODE, ready, vitrola, server, meshHost, sources,
    canImport: !!server && server.role !== 'friend',
    saveVitrola: async next => { await connectionStore.saveVitrola(next); setVitrola(next); },
    saveServer: async next => { await connectionStore.saveServer(next); setServer(next); },
    saveMeshHost: async next => { await connectionStore.saveMeshHost(next); setMeshHost(next); },
    vitrolaHome, vitrolaRandom, vitrolaSearch, acervoPacks, acervoItems,
    browse, collectionTracks, search, songById, trackSource, previewSource,
  }), [ready, vitrola, server, meshHost, sources, vitrolaHome, vitrolaRandom, vitrolaSearch, acervoPacks, acervoItems,
    browse, collectionTracks, search, songById, trackSource, previewSource]);

  return <LibraryContext.Provider value={value}>{children}</LibraryContext.Provider>;
}

export function useLibrary(): LibraryContextValue {
  const value = useContext(LibraryContext);
  if (!value) throw new Error('useLibrary fora do LibraryProvider');
  return value;
}

export const SOURCE_LABELS: Record<LibrarySourceId, string> = SOURCE_TITLES;
