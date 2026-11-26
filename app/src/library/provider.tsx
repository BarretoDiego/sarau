import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { DEMO_MODE } from '../config/env';
import type { TrackSource } from '../engine/types';
import { connectionStore, type SarauServerConnection, type VitrolaConnection } from '../pairing/store';
import { createAcervoClient, toCamelot, type AcervoItem } from './acervo';
import { DEMO_TRACKS, demoCrates } from './demo-library';
import {
  coverArtUrl, createSubsonicClient, originalFileUrl, songCacheKey, type SubsonicConnection, type SubsonicSong,
} from './opensubsonic';
import type { LibraryCollection, LibraryItemFilter, LibrarySourceId, LibraryTrack, LibraryTrackPage } from './types';

type Browse = LibraryTrackPage & { collections: LibraryCollection[]; collectionError?: string; trackError?: string };

type LibraryContextValue = {
  demo: boolean;
  ready: boolean;
  vitrola: VitrolaConnection | null;
  server: SarauServerConnection | null;
  meshHost: string | null;
  sources: LibrarySourceId[];
  saveVitrola: (value: VitrolaConnection | null) => Promise<void>;
  saveServer: (value: SarauServerConnection | null) => Promise<void>;
  saveMeshHost: (value: string | null) => Promise<void>;
  browse: (source: LibrarySourceId, cursor?: string, filter?: LibraryItemFilter) => Promise<Browse>;
  collectionTracks: (source: LibrarySourceId, collection: LibraryCollection, cursor?: string, filter?: LibraryItemFilter) => Promise<LibraryTrackPage>;
  search: (source: LibrarySourceId, query: string, cursor?: string, filter?: LibraryItemFilter, collection?: LibraryCollection) => Promise<LibraryTrackPage>;
  /** Resolve uma faixa do Vitrola pelo id (deep links `sarau://dj/load?song=`). */
  songById: (songId: string) => Promise<LibraryTrack | null>;
  /** Descreve a faixa para o motor (URL do ORIGINAL lossless + metadados). */
  trackSource: (track: LibraryTrack) => TrackSource;
};

const LibraryContext = createContext<LibraryContextValue | null>(null);

function subsonicConnection(v: VitrolaConnection): SubsonicConnection {
  return { baseUrl: v.baseUrl, auth: v.auth, clientName: 'Sarau' };
}

function fromSong(song: SubsonicSong, connection: SubsonicConnection): LibraryTrack {
  const coverSeed = song.coverArt ?? song.albumId ?? [song.album, song.artist, song.title].filter(Boolean).join('|');
  return {
    id: song.id, source: 'vitrola', title: song.title, artist: song.artist, album: song.album,
    durationSecs: song.duration, bpm: song.bpm || undefined, coverSeed,
    coverUrl: song.coverArt ? coverArtUrl(connection, song.coverArt, 600) : undefined,
  };
}

function fromAcervo(item: AcervoItem): LibraryTrack {
  const itemType = item.type === 'sample' || item.type === 'loop' ? item.type : undefined;
  return {
    id: item.id, source: 'acervo', title: item.name, itemType, packId: item.packId,
    album: itemType === 'loop' ? 'Loop' : itemType === 'sample' ? 'Sample' : undefined,
    tags: item.tags, fileFormat: item.format?.container ?? undefined, contentHash: item.sha256,
    durationSecs: item.format?.durationMs ? item.format.durationMs / 1000 : undefined,
    bpm: item.analysis?.bpm ?? undefined,
    key: item.analysis?.camelot ?? toCamelot(item.analysis?.key ?? undefined, item.analysis?.scale ?? undefined),
    coverSeed: item.packId ?? item.id,
  };
}

const fold = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const matches = (track: LibraryTrack, query: string) =>
  fold(`${track.title} ${track.artist ?? ''} ${track.album ?? ''}`).includes(fold(query.trim()));
const emptyPage: LibraryTrackPage = { tracks: [], nextCursor: null };

function errorText(error: unknown, fallback: string) {
  return error instanceof Error ? error.message : fallback;
}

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

  const sources = useMemo<LibrarySourceId[]>(() => {
    if (DEMO_MODE) return ['demo'];
    const list: LibrarySourceId[] = [];
    if (vitrola) list.push('vitrola');
    if (server) list.push('acervo');
    return list;
  }, [vitrola, server]);

  const acervoTracks = useCallback(async (filter: { q?: string; pack?: string; cursor?: string; type?: LibraryItemFilter } = {}): Promise<LibraryTrackPage> => {
    if (!acervo) return emptyPage;
    const page = await acervo.playableItems(filter);
    return { tracks: page.items.map(fromAcervo), nextCursor: page.nextCursor };
  }, [acervo]);

  const browse = useCallback(async (source: LibrarySourceId, cursor?: string, filter?: LibraryItemFilter): Promise<Browse> => {
    if (source === 'vitrola' && subsonicClient && subsonic) {
      const [albumsResult, playlistsResult] = await Promise.allSettled([
        subsonicClient.albums('newest', 30),
        subsonicClient.playlists(),
      ]);
      if (albumsResult.status === 'rejected' && playlistsResult.status === 'rejected') throw albumsResult.reason;
      const albums = albumsResult.status === 'fulfilled' ? albumsResult.value : [];
      const playlists = playlistsResult.status === 'fulfilled' ? playlistsResult.value : [];
      let trackError: string | undefined;
      const songs = await subsonicClient.recentSongs(albums).catch((error: unknown) => {
        trackError = errorText(error, 'Não foi possível carregar as faixas recentes.');
        return [];
      });
      const collectionsFailure = albumsResult.status === 'rejected' ? albumsResult : playlistsResult;
      return {
        collections: [
          ...playlists.map(p => ({ id: p.id, title: p.name, subtitle: `${p.songCount ?? 0} faixas`, coverSeed: p.coverArt ?? p.id, coverUrl: p.coverArt ? coverArtUrl(subsonic, p.coverArt, 300) : undefined, kind: 'playlist' as const })),
          ...albums.map(a => ({ id: a.id, title: a.name, subtitle: a.artist, coverSeed: a.coverArt ?? a.id, coverUrl: a.coverArt ? coverArtUrl(subsonic, a.coverArt, 300) : undefined, kind: 'album' as const })),
        ],
        tracks: songs.map(song => fromSong(song, subsonic)),
        nextCursor: null,
        collectionError: collectionsFailure.status === 'rejected'
          ? errorText(collectionsFailure.reason, 'Não foi possível carregar as coleções do Vitrola.') : undefined,
        trackError,
      };
    }
    if (source === 'acervo' && acervo) {
      if (cursor) return { collections: [], ...await acervoTracks({ cursor, type: filter }) };
      const [packs, page] = await Promise.allSettled([acervo.allPacks(), acervoTracks({ type: filter })]);
      if (packs.status === 'rejected' && page.status === 'rejected') throw page.reason;
      return {
        collections: packs.status === 'fulfilled' ? packs.value.map(pack => ({
          id: pack.id, title: pack.name, subtitle: pack.author ?? undefined, coverSeed: pack.id, kind: 'pack' as const,
          itemCount: pack.itemCount, countsByType: pack.countsByType ?? pack.counts,
        })) : [],
        ...(page.status === 'fulfilled' ? page.value : emptyPage),
        collectionError: packs.status === 'rejected' ? errorText(packs.reason, 'Não foi possível carregar os packs.') : undefined,
        trackError: page.status === 'rejected' ? errorText(page.reason, 'Não foi possível carregar os sons.') : undefined,
      };
    }
    return source === 'demo' && DEMO_MODE
      ? { collections: demoCrates(DEMO_TRACKS), tracks: DEMO_TRACKS, nextCursor: null }
      : { collections: [], tracks: [], nextCursor: null };
  }, [subsonicClient, subsonic, acervo, acervoTracks]);

  const collectionTracks = useCallback(async (source: LibrarySourceId, collection: LibraryCollection, cursor?: string, filter?: LibraryItemFilter): Promise<LibraryTrackPage> => {
    if (source === 'vitrola' && subsonicClient && subsonic) {
      const songs = collection.kind === 'playlist'
        ? (await subsonicClient.playlist(collection.id)).entry ?? []
        : (await subsonicClient.album(collection.id)).song ?? [];
      return { tracks: songs.map(song => fromSong(song, subsonic)), nextCursor: null };
    }
    if (source === 'acervo') return acervoTracks({ pack: collection.id, cursor, type: filter });
    if (source !== 'demo' || !DEMO_MODE) return { tracks: [], nextCursor: null };
    const crate = demoCrates(DEMO_TRACKS).find(c => c.id === collection.id);
    return { tracks: crate ? DEMO_TRACKS.filter(track => crate.trackIds.includes(track.id)) : DEMO_TRACKS, nextCursor: null };
  }, [subsonicClient, subsonic, acervoTracks]);

  const search = useCallback(async (source: LibrarySourceId, query: string, cursor?: string, filter?: LibraryItemFilter, collection?: LibraryCollection): Promise<LibraryTrackPage> => {
    if (!query.trim()) return collection ? collectionTracks(source, collection, cursor, filter) : browse(source, cursor, filter);
    if (source === 'acervo') return acervoTracks({ q: query, cursor, pack: collection?.id, type: filter });
    if (collection) {
      const { tracks } = await collectionTracks(source, collection);
      return { tracks: tracks.filter(track => matches(track, query)), nextCursor: null };
    }
    if (source === 'vitrola' && subsonicClient && subsonic) {
      const { songs, nextCursor } = await subsonicClient.search(query, cursor);
      return { tracks: songs.map(song => fromSong(song, subsonic)), nextCursor };
    }
    return { tracks: source === 'demo' && DEMO_MODE ? DEMO_TRACKS.filter(track => matches(track, query)) : [], nextCursor: null };
  }, [browse, collectionTracks, subsonicClient, subsonic, acervoTracks]);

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

  const value = useMemo<LibraryContextValue>(() => ({
    demo: DEMO_MODE, ready, vitrola, server, meshHost, sources,
    saveVitrola: async next => { await connectionStore.saveVitrola(next); setVitrola(next); },
    saveServer: async next => { await connectionStore.saveServer(next); setServer(next); },
    saveMeshHost: async next => { await connectionStore.saveMeshHost(next); setMeshHost(next); },
    browse, collectionTracks, search, songById, trackSource,
  }), [ready, vitrola, server, meshHost, sources, browse, collectionTracks, search, songById, trackSource]);

  return <LibraryContext.Provider value={value}>{children}</LibraryContext.Provider>;
}

export function useLibrary(): LibraryContextValue {
  const value = useContext(LibraryContext);
  if (!value) throw new Error('useLibrary fora do LibraryProvider');
  return value;
}

export const SOURCE_LABELS: Record<LibrarySourceId, string> = { demo: 'Demonstração', vitrola: 'Vitrola', acervo: 'Acervo' };
