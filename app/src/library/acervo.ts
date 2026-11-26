/**
 * Cliente do servidor Sarau (Acervo de sons, docs/creative/sound-library.md §5).
 * Autenticação: token por aparelho do Pairing v2 em `Authorization: Bearer` (nunca na query).
 */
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
  sha256?: string;
  format?: { container?: string | null; durationMs?: number | null; sampleRate?: number | null; channels?: number | null };
  analysis?: { bpm?: number | null; key?: string | null; scale?: string | null; camelot?: string | null };
  tags?: string[];
};

type PackCounts = Partial<Record<LibraryCatalogItemType, number>>;
export type AcervoPack = {
  id: string;
  name: string;
  author?: string | null;
  license?: { id: string; attribution?: string | null; shareWithFriends?: boolean } | string;
  itemCount?: number;
  countsByType?: PackCounts;
  counts?: PackCounts;
};
export type AcervoConnection = { baseUrl: string; token: string };

type Query = Record<string, string | number | undefined>;
type ItemQuery = { q?: string; type?: string; bpmMin?: number; bpmMax?: number; key?: string; pack?: string; cursor?: string };
type ItemPage = { items?: AcervoItem[]; nextCursor?: string | null };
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

export function createAcervoClient(connection: AcervoConnection, fetchImpl: FetchLike = fetch as unknown as FetchLike) {
  async function get<T>(path: string, query: Query = {}): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const response = await fetchImpl(acervoUrl(connection.baseUrl, path, query), { headers: authHeaders(connection), signal: controller.signal });
      if (response.status === 401 || response.status === 403) throw new Error('O servidor Sarau recusou o acesso. Pareie de novo.');
      if (!response.ok) throw new Error(`O servidor Sarau respondeu HTTP ${response.status}.`);
      return (await response.json()) as T;
    } catch (error) {
      throw error instanceof Error && error.message.startsWith('O servidor Sarau') ? error : new Error('Servidor Sarau sem resposta.');
    } finally {
      clearTimeout(timer);
    }
  }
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
    items: (query: ItemQuery = {}) => get<ItemPage>('/v1/items', query),
    async playableItems(filter: Pick<ItemQuery, 'q' | 'pack' | 'cursor'> & { type?: LibraryItemFilter } = {}) {
      const { type = 'sample,loop', ...query } = filter;
      const page = await get<ItemPage>('/v1/items', { ...query, type });
      return { items: page.items ?? [], nextCursor: page.nextCursor || null };
    },
    previewUrl: (itemId: string) => acervoUrl(connection.baseUrl, `/v1/items/${encodeURIComponent(itemId)}/preview`),
    blobUrl: (sha256: string) => acervoUrl(connection.baseUrl, `/v1/blobs/${encodeURIComponent(sha256)}`),
    headers: () => authHeaders(connection),
  };
}
