/**
 * Cliente OpenSubsonic mínimo para o Sarau (biblioteca do Vitrola / Navidrome).
 * Inspirado em `apps/discoteca/expo-client/opensubsonic.ts`, reduzido ao que o DJ e os Pads usam:
 * navegar (artistas, álbuns, playlists, busca), capa e URLs do arquivo ORIGINAL para o motor.
 *
 * Credenciais OpenSubsonic vão na query (`apiKey` ou `u`/`t`/`s`). Por isso:
 * - nunca registre uma URL montada aqui sem passar por `redactUrl`;
 * - `describeRequest` existe para logs/diagnóstico e já sai sem segredo.
 */

import { failureMessage, httpFailureKind, isTransient, NetworkFailure, withRetry, type FailureKind, type RetryOptions } from './net-errors.ts';

export type SubsonicAuth =
  | { kind: 'apiKey'; apiKey: string }
  | { kind: 'token'; username: string; token: string; salt: string };

export type SubsonicConnection = { baseUrl: string; auth: SubsonicAuth; clientName?: string };

export type SubsonicSong = {
  id: string; title: string; artist?: string; album?: string; albumId?: string; coverArt?: string;
  duration?: number; bpm?: number; suffix?: string; contentType?: string; bitRate?: number;
  musicBrainzId?: string; path?: string;
};
export type SubsonicAlbum = { id: string; name: string; artist?: string; artistId?: string; coverArt?: string; songCount?: number; year?: number; song?: SubsonicSong[] };
export type SubsonicArtist = { id: string; name: string; albumCount?: number; coverArt?: string; album?: SubsonicAlbum[] };
export type SubsonicPlaylist = { id: string; name: string; songCount?: number; duration?: number; coverArt?: string; entry?: SubsonicSong[] };

const SECRET_PARAMS = ['apiKey', 'apikey', 't', 's', 'p', 'u', 'token', 'password'];
const SEARCH_SONG_COUNT = 60;
const RECENT_ALBUM_COUNT = 6;
const DISCOVERY_TRACKS_PER_ALBUM = 5;
type Params = Record<string, string | number | boolean | undefined>;

export function normalizeBaseUrl(raw: string): string {
  const url = new URL(raw.trim());
  if (url.protocol !== 'https:') throw new Error('O Vitrola precisa de um endereço HTTPS.');
  if (url.username || url.password) throw new Error('O endereço não pode conter usuário ou senha.');
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

function authParams(connection: SubsonicConnection): Record<string, string> {
  const auth = connection.auth;
  return {
    ...(auth.kind === 'apiKey' ? { apiKey: auth.apiKey } : { u: auth.username, t: auth.token, s: auth.salt }),
    v: '1.16.1',
    c: connection.clientName ?? 'Sarau',
    f: 'json',
  };
}

/** Monta `<base>/rest/<endpoint>.view?…` com a autenticação. A URL resultante CONTÉM credencial. */
export function buildSubsonicUrl(connection: SubsonicConnection, endpoint: string, params: Params = {}): string {
  if (!/^[A-Za-z0-9]+$/.test(endpoint)) throw new Error(`Endpoint OpenSubsonic inválido: ${endpoint}`);
  const query = new URLSearchParams(authParams(connection));
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) query.set(key, String(value));
  }
  return `${normalizeBaseUrl(connection.baseUrl)}/rest/${endpoint}.view?${query.toString()}`;
}

/** Remove credenciais de uma URL (OpenSubsonic, Acervo ou qualquer outra) para log/diagnóstico. */
export function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    for (const key of SECRET_PARAMS) if (url.searchParams.has(key)) url.searchParams.set(key, '***');
    if (url.username || url.password) { url.username = ''; url.password = ''; }
    return url.toString().replace(/%2A%2A%2A/g, '***');
  } catch {
    return '[url inválida]';
  }
}

export const describeRequest = (connection: SubsonicConnection, endpoint: string, params: Params = {}) =>
  redactUrl(buildSubsonicUrl(connection, endpoint, params));

/** Arquivo original sem transcodificação (FLAC/ALAC) — o que o motor precisa para keylock/stretch. */
export const originalFileUrl = (connection: SubsonicConnection, songId: string) =>
  buildSubsonicUrl(connection, 'download', { id: songId });

/** Fallback de streaming bit-perfect (`format=raw`) quando `download` estiver desabilitado no servidor. */
export const rawStreamUrl = (connection: SubsonicConnection, songId: string) =>
  buildSubsonicUrl(connection, 'stream', { id: songId, format: 'raw' });

/** Prévia leve (transcodificada) para ouvir antes de escolher; o deck continua usando o original. */
export const previewStreamUrl = (connection: SubsonicConnection, songId: string) =>
  buildSubsonicUrl(connection, 'stream', { id: songId, format: 'mp3', maxBitRate: 192 });

export const coverArtUrl = (connection: SubsonicConnection, coverId: string, size = 600) =>
  buildSubsonicUrl(connection, 'getCoverArt', { id: coverId, size });

/** Chave de cache local sem credencial (`vitrola:<host>:<songId>`). */
export function songCacheKey(connection: SubsonicConnection, songId: string): string {
  return `vitrola:${new URL(normalizeBaseUrl(connection.baseUrl)).host}:${songId}`;
}

type Envelope<T> = { 'subsonic-response': { status: 'ok' | 'failed'; error?: { code: number; message?: string } } & T };
type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export class SubsonicError extends NetworkFailure {
  readonly code?: number;
  readonly httpStatus?: number;

  constructor(message: string, code?: number, httpStatus?: number, kind: FailureKind = httpStatus ? httpFailureKind(httpStatus) : code ? 'auth' : 'other') {
    super(message, kind);
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

const SERVICE = 'O Vitrola';

export type SubsonicClientOptions = RetryOptions & { timeoutMs?: number };

export function createSubsonicClient(connection: SubsonicConnection, fetchImpl: FetchLike = fetch as unknown as FetchLike, options: SubsonicClientOptions = {}) {
  async function once<T>(endpoint: string, params: Params): Promise<T> {
    const url = buildSubsonicUrl(connection, endpoint, params);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, options.timeoutMs ?? 12_000);
    try {
      const response = await fetchImpl(url, { signal: controller.signal });
      if (!response.ok) {
        const kind = httpFailureKind(response.status);
        throw new SubsonicError(failureMessage(SERVICE, kind, response.status), undefined, response.status, kind);
      }
      const body = (await response.json()) as Envelope<T>;
      const payload = body?.['subsonic-response'];
      if (payload?.status !== 'ok') {
        const code = payload?.error?.code;
        const denied = code === 40 || code === 41 || code === 44 || code === 50;
        throw new SubsonicError(denied ? failureMessage(SERVICE, 'auth') : `Resposta OpenSubsonic inválida (${code ?? 'sem código'}).`,
          code, undefined, denied ? 'auth' : 'other');
      }
      return payload as T;
    } catch (error) {
      if (error instanceof SubsonicError) throw error;
      // Nunca propague a mensagem crua: alguns runtimes incluem a URL (com credencial) no erro.
      const kind = timedOut ? 'timeout' : 'unreachable';
      throw new SubsonicError(failureMessage(SERVICE, kind), undefined, undefined, kind);
    } finally {
      clearTimeout(timer);
    }
  }
  /** Leituras repetem sozinhas nas falhas passageiras (servidor ocupado, tempo esgotado). */
  const request = <T,>(endpoint: string, params: Params = {}) => withRetry(() => once<T>(endpoint, params), options);

  const album = async (id: string) => (await request<{ album: SubsonicAlbum }>('getAlbum', { id })).album;

  return {
    ping: () => request('ping').then(() => true),
    artists: async () => {
      const res = await request<{ artists?: { index?: { artist?: SubsonicArtist[] }[] } }>('getArtists');
      return (res.artists?.index ?? []).flatMap(group => group.artist ?? []);
    },
    artist: async (id: string) => (await request<{ artist: SubsonicArtist }>('getArtist', { id })).artist,
    albums: async (type: 'newest' | 'recent' | 'frequent' | 'alphabeticalByName' | 'random' = 'newest', size = 40, offset = 0) =>
      (await request<{ albumList2?: { album?: SubsonicAlbum[] } }>('getAlbumList2', { type, size, offset })).albumList2?.album ?? [],
    album,
    async recentSongs(albums: readonly SubsonicAlbum[]) {
      // The paired Vitrola gateway serves album detail and does not expose getRandomSongs.
      const results = await Promise.allSettled(albums.slice(0, RECENT_ALBUM_COUNT)
        .map(async entry => entry.song ?? (await album(entry.id))?.song ?? []));
      const available = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
      if (!available.length && results[0]?.status === 'rejected') throw results[0].reason;
      const songs = new Map<string, SubsonicSong>();
      for (let index = 0; index < DISCOVERY_TRACKS_PER_ALBUM; index++) {
        for (const tracks of available) {
          const track = tracks[index];
          if (track && !songs.has(track.id)) songs.set(track.id, track);
        }
      }
      return Array.from(songs.values());
    },
    /**
     * Faixas aleatórias. Usa `getRandomSongs`; o gateway pareado do Vitrola não expõe esse endpoint,
     * então cai para álbuns aleatórios (`getAlbumList2?type=random`) e pega faixas deles.
     */
    async randomSongs(size = 24) {
      try {
        const res = await request<{ randomSongs?: { song?: SubsonicSong[] } }>('getRandomSongs', { size });
        return res.randomSongs?.song ?? [];
      } catch (error) {
        // Só a falta do endpoint cai para álbuns aleatórios; rede, tempo esgotado ou servidor ocupado sobem.
        if (!(error instanceof SubsonicError) || isTransient(error.kind)) throw error;
        const albums = (await request<{ albumList2?: { album?: SubsonicAlbum[] } }>('getAlbumList2', { type: 'random', size: RECENT_ALBUM_COUNT }))
          .albumList2?.album ?? [];
        const results = await Promise.allSettled(albums.map(async entry => entry.song ?? (await album(entry.id))?.song ?? []));
        const lists = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
        if (!lists.length && results[0]?.status === 'rejected') throw results[0].reason;
        // Alterna entre os álbuns sorteados para a lista não sair agrupada por disco.
        const songs: SubsonicSong[] = [];
        for (let index = 0; songs.length < size && lists.some(list => index < list.length); index++) {
          for (const list of lists) if (list[index] && songs.length < size) songs.push(list[index]);
        }
        return songs;
      }
    },
    playlists: async () => {
      try {
        return (await request<{ playlists?: { playlist?: SubsonicPlaylist[] } }>('getPlaylists')).playlists?.playlist ?? [];
      } catch (error) {
        // O gateway legado do Vitrola permite ler álbuns, mas bloqueia a listagem de playlists.
        if (error instanceof SubsonicError && error.httpStatus === 403
          && connection.auth.kind === 'apiKey' && normalizeBaseUrl(connection.baseUrl).endsWith('/paired')) {
          return [];
        }
        throw error;
      }
    },
    playlist: async (id: string) => (await request<{ playlist: SubsonicPlaylist }>('getPlaylist', { id })).playlist,
    song: async (id: string) => (await request<{ song: SubsonicSong }>('getSong', { id })).song,
    search: async (query: string, cursor?: string) => {
      const nextOffset = Number(cursor ?? '0');
      const offset = Number.isSafeInteger(nextOffset) && nextOffset >= 0 ? nextOffset : 0;
      const res = await request<{ searchResult3?: { artist?: SubsonicArtist[]; album?: SubsonicAlbum[]; song?: SubsonicSong[] } }>(
        'search3', { query, artistCount: offset ? 0 : 10, albumCount: offset ? 0 : 20, songCount: SEARCH_SONG_COUNT, songOffset: offset || undefined });
      const songs = res.searchResult3?.song ?? [];
      return {
        artists: res.searchResult3?.artist ?? [],
        albums: res.searchResult3?.album ?? [],
        songs,
        nextCursor: songs.length === SEARCH_SONG_COUNT ? String(offset + SEARCH_SONG_COUNT) : null,
      };
    },
  };
}

export type SubsonicClient = ReturnType<typeof createSubsonicClient>;
