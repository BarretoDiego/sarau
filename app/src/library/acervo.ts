/**
 * Cliente do servidor Sarau (Acervo de sons, docs/creative/sound-library.md §5).
 * Autenticação: token por aparelho do Pairing v2 em `Authorization: Bearer` (nunca na query).
 */
import { failureMessage, httpFailureKind, NetworkFailure, withRetry, type FailureKind, type RetryOptions } from './net-errors.ts';
import type { LibraryCatalogItemType, LibraryItemFilter } from './types';

export const SUITE_MANIFEST_PATH = '/.well-known/suite-service.json';

export type SuiteManifest = {
  suite: string;
  app: string;
  displayName?: string;
  version?: string;
  pairing?: { version: number; scheme?: string; claimPath?: string };
  capabilities?: string[];
  healthPath?: string;
  license?: string;
};

/** O servidor Sarau se anuncia como `app: "sarau"` (o Acervo é o serviço de catálogo dele). */
export const SARAU_SERVER_APPS = ['sarau', 'acervo'] as const;

export function isSuiteManifest(value: unknown, app?: string | readonly string[]): value is SuiteManifest {
  if (!value || typeof value !== 'object') return false;
  const manifest = value as Partial<SuiteManifest>;
  if ((manifest.suite !== 'selfstream' && manifest.suite !== 'barreto-suite') || typeof manifest.app !== 'string') return false;
  if (!app) return true;
  return (typeof app === 'string' ? [app] : app).includes(manifest.app);
}

export type AcervoItem = {
  id: string;
  packId?: string;
  type: string;
  name: string;
  path?: string;
  sha256?: string;
  size?: number;
  format?: { container?: string | null; durationMs?: number | null; sampleRate?: number | null; channels?: number | null };
  /**
   * BPM e tom só vêm quando o servidor confia neles (loops e sons longos com análise confiável);
   * as confianças vêm sempre (servidores antigos mandam BPM/tom de tudo).
   */
  analysis?: {
    bpm?: number | null; bpmConfidence?: number | null;
    key?: string | null; scale?: string | null; camelot?: string | null; keyConfidence?: number | null;
  };
  tags?: string[];
};

type PackCounts = Partial<Record<LibraryCatalogItemType, number>>;
export type AcervoPack = {
  id: string;
  name: string;
  author?: string | null;
  license?: { id: string; attribution?: string | null; shareWithFriends?: boolean } | string;
  itemCount?: number;
  /** Soma dos bytes dos itens do pack. */
  size?: number;
  countsByType?: PackCounts;
  counts?: PackCounts;
};
export type AcervoConnection = { baseUrl: string; token: string };

/** Família de instrumento definida pelo servidor (docs/instrument-zones.md §1). */
export type InstrumentFamily = 'keys' | 'strings' | 'bass' | 'drums' | 'winds' | 'mallets' | 'orchestral' | 'other';

/** Um item `type = instrument` que virou zonas tocáveis (`GET /v1/instruments`). */
export type AcervoInstrument = {
  itemId: string;
  name: string;
  packId: string;
  packName: string;
  family: InstrumentFamily;
  zoneCount: number;
  totalBytes: number;
  /** `[menor lokey, maior hikey]` (`[0, 127]` se o servidor não mandar). */
  keyRange: [number, number];
  velocityLayers: number;
  license: string;
  attribution: string | null;
  /** Muda quando as zonas resolvidas podem mudar (SFZ, pack, família); servidores antigos não mandam. */
  fingerprint?: string;
};

/** Peça de bateria deduzida pelo servidor (`family = drums`); null fora da bateria. */
export type DrumPiece = 'kick' | 'snare' | 'closedHat' | 'openHat' | 'floorTom' | 'rackTom' | 'clap' | 'crash' | 'ride' | 'other';
export type ZoneLoopMode = 'no_loop' | 'one_shot' | 'loop_continuous' | 'loop_sustain';

/** Uma zona resolvida do SFZ; o blob baixa por `GET /v1/blobs/{sha256}`. */
export type AcervoInstrumentZone = {
  itemId: string;
  sha256: string;
  bytes: number;
  container: string | null;
  lokey: number;
  hikey: number;
  rootKey: number;
  lovel: number;
  hivel: number;
  tuneCents: number;
  gainDb: number;
  /** Round-robin (`seq_position`/`seq_length`, 1-based) e faixa aleatória (`lorand`/`hirand`, 0..1). */
  seqPosition: number;
  seqLength: number;
  randLo: number;
  randHi: number;
  /** `loop_mode` e pontos de loop em frames do sample. */
  loopMode: ZoneLoopMode;
  loopStart: number | null;
  loopEnd: number | null;
  piece: DrumPiece | null;
};

/** `GET /v1/items/{id}/instrument`. */
export type AcervoInstrumentZones = {
  itemId: string;
  name: string;
  family: InstrumentFamily;
  packId: string;
  zones: AcervoInstrumentZone[];
  warnings: string[];
  /** O mesmo `fingerprint` de `/v1/instruments` (ausente em servidores antigos). */
  fingerprint?: string;
};

const LOOP_MODES: readonly ZoneLoopMode[] = ['no_loop', 'one_shot', 'loop_continuous', 'loop_sustain'];
const DRUM_PIECES: readonly DrumPiece[] = ['kick', 'snare', 'closedHat', 'openHat', 'floorTom', 'rackTom', 'clap', 'crash', 'ride', 'other'];
const num = (value: unknown, fallback: number) => typeof value === 'number' && Number.isFinite(value) ? value : fallback;
const nullableNum = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : null;

/** Completa campos opcionais com os padrões do SFZ (servidores antigos não mandam round-robin/loop/peça). */
export function normalizeZone(zone: Partial<AcervoInstrumentZone> & { itemId: string; sha256: string }): AcervoInstrumentZone {
  return {
    itemId: zone.itemId, sha256: zone.sha256, bytes: num(zone.bytes, 0), container: zone.container ?? null,
    lokey: num(zone.lokey, 0), hikey: num(zone.hikey, 127), rootKey: num(zone.rootKey, 60),
    lovel: num(zone.lovel, 1), hivel: num(zone.hivel, 127), tuneCents: num(zone.tuneCents, 0), gainDb: num(zone.gainDb, 0),
    seqPosition: num(zone.seqPosition, 1), seqLength: num(zone.seqLength, 1), randLo: num(zone.randLo, 0), randHi: num(zone.randHi, 1),
    loopMode: zone.loopMode && LOOP_MODES.includes(zone.loopMode) ? zone.loopMode : 'no_loop',
    loopStart: nullableNum(zone.loopStart), loopEnd: nullableNum(zone.loopEnd),
    piece: zone.piece && DRUM_PIECES.includes(zone.piece) ? zone.piece : null,
  };
}

/** Falha do servidor Sarau, com o status HTTP (0 sem resposta) para quem precisa distinguir 404/422. */
export class AcervoHttpError extends NetworkFailure {
  readonly status: number;

  constructor(message: string, status: number, kind: FailureKind = status ? httpFailureKind(status) : 'unreachable') {
    super(message, kind);
    this.status = status;
  }
}

const SERVICE = 'O servidor Sarau';

type Query = Record<string, string | number | undefined>;
export type ItemQuery = {
  q?: string;
  /** Lista separada por vírgula (`sample,loop`). */
  type?: string;
  bpmMin?: number;
  bpmMax?: number;
  /** Tom (`A`, `F#`, `Gb`) e modo (`major`/`minor`). */
  key?: string;
  scale?: string;
  pack?: string;
  sort?: 'name' | 'bpm' | 'recent' | 'duration';
  limit?: number;
  cursor?: string;
};
/** Como o servidor entendeu `q` (`loop 120` → `loop` + 115,2–124,8 BPM). */
export type AcervoQueryEcho = { text?: string; bpmMin?: number | null; bpmMax?: number | null; strict?: boolean };
type ItemPage = { items?: AcervoItem[]; nextCursor?: string | null; countsByType?: PackCounts; query?: AcervoQueryEcho };
type PackPage = { packs?: AcervoPack[]; items?: AcervoPack[]; nextCursor?: string | null };

export function acervoUrl(baseUrl: string, path: string, query: Query = {}): string {
  const base = new URL(baseUrl);
  if (base.protocol !== 'https:') throw new Error('O servidor Sarau precisa de HTTPS.');
  const url = new URL(path.startsWith('/') ? path : `/${path}`, base.origin);
  for (const [key, value] of Object.entries(query)) if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
  return url.toString();
}

export const authHeaders = (connection: AcervoConnection) => ({ Authorization: `Bearer ${connection.token}` });

/** Camelot a partir de tom + modo do Acervo (ex.: A minor → 8A). */
export function toCamelot(key?: string, scale?: string): string {
  if (!key) return '';
  const minor = ['A', 'E', 'B', 'F#', 'C#', 'G#', 'D#', 'A#', 'F', 'C', 'G', 'D'];
  const major = ['C', 'G', 'D', 'A', 'E', 'B', 'F#', 'C#', 'G#', 'D#', 'A#', 'F'];
  const flats: Record<string, string> = { Db: 'C#', Eb: 'D#', Gb: 'F#', Ab: 'G#', Bb: 'A#' };
  const k = flats[key] ?? key;
  const list = scale === 'minor' ? minor : major;
  const index = list.indexOf(k);
  if (index < 0) return '';
  const number = ((index + 8 - 1) % 12) + 1;
  return `${number}${scale === 'minor' ? 'A' : 'B'}`;
}

type FetchLike = (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export type AcervoClientOptions = RetryOptions & { timeoutMs?: number };

export function createAcervoClient(connection: AcervoConnection, fetchImpl: FetchLike = fetch as unknown as FetchLike, options: AcervoClientOptions = {}) {
  async function once<T>(path: string, query: Query): Promise<T> {
    const url = acervoUrl(connection.baseUrl, path, query);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, options.timeoutMs ?? 12_000);
    try {
      const response = await fetchImpl(url, { headers: authHeaders(connection), signal: controller.signal });
      if (!response.ok) {
        const kind = httpFailureKind(response.status);
        throw new AcervoHttpError(failureMessage(SERVICE, kind, response.status), response.status, kind);
      }
      return (await response.json()) as T;
    } catch (error) {
      if (error instanceof AcervoHttpError) throw error;
      const kind = timedOut ? 'timeout' : 'unreachable';
      throw new AcervoHttpError(failureMessage(SERVICE, kind), 0, kind);
    } finally {
      clearTimeout(timer);
    }
  }
  /** Leituras repetem sozinhas nas falhas passageiras (servidor ocupado, tempo esgotado). */
  const get = <T,>(path: string, query: Query = {}) => withRetry(() => once<T>(path, query), options);
  const packPage = async (query: { q?: string; cursor?: string; limit?: number } = {}) => {
    const page = await get<PackPage>('/v1/packs', query);
    return { packs: page.packs ?? page.items ?? [], nextCursor: page.nextCursor || null };
  };
  return {
    whoami: () => get<{ name?: string; app?: string; role?: string }>('/v1/pair'),
    packs: (q?: string) => packPage({ q }).then(page => page.packs),
    async allPacks() {
      const packs = new Map<string, AcervoPack>();
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await packPage({ cursor, limit: 100 });
        for (const pack of page.packs) packs.set(pack.id, pack);
        cursor = page.nextCursor ?? undefined;
        if (cursor !== undefined) {
          if (cursors.has(cursor)) throw new Error('O servidor Sarau não conseguiu completar a lista de packs.');
          cursors.add(cursor);
        }
      } while (cursor !== undefined);
      return Array.from(packs.values());
    },
    packPage,
    /**
     * Busca facetada de itens; devolve sempre `{ items, nextCursor }` e, na primeira página de
     * servidores novos, `counts` (por tipo, ignorando o filtro de tipo) e `query` (BPM entendido na busca).
     */
    async items(query: ItemQuery = {}) {
      const page = await get<ItemPage>('/v1/items', query);
      return {
        items: page.items ?? [], nextCursor: page.nextCursor || null,
        ...(page.countsByType ? { counts: page.countsByType } : {}),
        ...(page.query ? { query: page.query } : {}),
      };
    },
    async playableItems(filter: Pick<ItemQuery, 'q' | 'pack' | 'cursor'> & { type?: LibraryItemFilter } = {}) {
      const { type = 'sample,loop', ...query } = filter;
      const page = await get<ItemPage>('/v1/items', { ...query, type });
      return { items: page.items ?? [], nextCursor: page.nextCursor || null };
    },
    /** Instrumentos SFZ do Acervo já resolvidos em zonas (docs/instrument-zones.md §1). */
    async listInstruments(): Promise<AcervoInstrument[]> {
      const body = await get<{ instruments?: (Omit<AcervoInstrument, 'keyRange'> & { keyRange?: [number, number] | null })[] }>('/v1/instruments');
      return (body.instruments ?? []).map(instrument => ({ ...instrument, keyRange: instrument.keyRange ?? [0, 127], attribution: instrument.attribution ?? null }));
    },
    /** Zonas do SFZ de um instrumento. `AcervoHttpError` 404 (não é instrumento) ou 422 (sem zonas). */
    async instrumentZones(itemId: string): Promise<AcervoInstrumentZones> {
      type RawZones = Omit<Partial<AcervoInstrumentZones>, 'zones'> & { zones?: Parameters<typeof normalizeZone>[0][] };
      const body = await get<RawZones>(`/v1/items/${encodeURIComponent(itemId)}/instrument`);
      return {
        itemId: body.itemId ?? itemId, name: body.name ?? '', family: body.family ?? 'other', packId: body.packId ?? '',
        zones: (body.zones ?? []).map(normalizeZone), warnings: body.warnings ?? [],
        ...(typeof body.fingerprint === 'string' && body.fingerprint ? { fingerprint: body.fingerprint } : {}),
      };
    },
    /** `POST /v1/imports` (multipart; só aparelhos do dono). */
    importUrl: () => acervoUrl(connection.baseUrl, '/v1/imports'),
    previewUrl: (itemId: string) => acervoUrl(connection.baseUrl, `/v1/items/${encodeURIComponent(itemId)}/preview`),
    blobUrl: (sha256: string) => acervoUrl(connection.baseUrl, `/v1/blobs/${encodeURIComponent(sha256)}`),
    headers: () => authHeaders(connection),
  };
}
