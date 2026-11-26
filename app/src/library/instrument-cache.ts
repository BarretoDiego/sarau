/**
 * Cache local dos instrumentos do Acervo (`docs/instrument-zones.md` §3).
 *
 * Lista os instrumentos e as zonas pelo cliente do Acervo, escolhe só as zonas que o app toca
 * (`selectPlayedZones`), baixa o blob de cada uma (`GET /v1/blobs/{sha256}` com
 * `Authorization: Bearer`) pelo `downloadToCache` do módulo nativo e devolve as zonas com caminhos
 * locais, prontas para `engine.loadInstrumentZones`.
 *
 * - Concorrência limitada (4 por padrão), progresso por zona e por bytes, cancelamento por `AbortSignal`.
 * - Um sha256 baixa uma vez só, mesmo repetido entre zonas, instrumentos ou chamadas simultâneas.
 * - Um índice persistido (sha256 → caminho, instrumento → zonas) faz a segunda vez ser instantânea
 *   e retoma uma baixa interrompida a partir do que já chegou.
 *
 * Sem dependências de React Native: as dependências de plataforma chegam por injeção.
 */
import { planVoiceZones } from '../engine/instrument-params.ts';
import type { InstrumentZone } from '../engine/types.ts';
import type { AcervoInstrument, AcervoInstrumentZone, AcervoInstrumentZones } from './acervo.ts';

export type BlobDownloader = (url: string, headers: Record<string, string>, cacheKey: string) => Promise<string>;
export type CacheIndexStore = { load(): Promise<string | null>; save(value: string): Promise<void> };
export type InstrumentCacheClient = {
  listInstruments(): Promise<AcervoInstrument[]>;
  instrumentZones(itemId: string): Promise<AcervoInstrumentZones>;
  blobUrl(sha256: string): string;
  headers(): Record<string, string>;
};

export type InstrumentDownloadProgress = {
  /** Blobs distintos prontos / total. */
  done: number;
  total: number;
  bytesDone: number;
  bytesTotal: number;
  /** 0..1 por bytes (ou por blobs quando o servidor não informa tamanhos). */
  fraction: number;
};

export type PreparedInstrument = {
  itemId: string;
  name: string;
  zones: InstrumentZone[];
  warnings: string[];
  /** Verdadeiro quando nada precisou de rede. */
  fromCache: boolean;
};

type IndexedInstrument = {
  name: string;
  family?: AcervoInstrument['family'];
  zones: AcervoInstrumentZone[];
  warnings: string[];
  /** `fingerprint` do servidor quando as zonas foram buscadas (ausente em servidores antigos). */
  fingerprint?: string;
  /** Um blob das zonas sumiu do servidor (404): buscar as zonas de novo antes de usar. */
  stale?: boolean;
};
type CacheIndex = { version: 1; blobs: Record<string, string>; instruments: Record<string, IndexedInstrument> };

export class InstrumentDownloadCancelled extends Error {
  constructor() {
    super('Download cancelado.');
    this.name = 'AbortError';
  }
}

export const INSTRUMENT_BLOB_CACHE_PREFIX = 'acervo-blob:';

/** O blob não existe mais no servidor (`downloadToCache` rejeita com "download failed: HTTP 404"). */
export function isMissingBlob(error: unknown) {
  return error instanceof Error && /\bHTTP 404\b/.test(error.message);
}
const INDEX_VERSION = 1;

export function blobCacheKey(sha256: string) {
  return `${INSTRUMENT_BLOB_CACHE_PREFIX}${sha256}`;
}

/** Zonas do Acervo + caminhos locais → formato do motor. Zonas sem arquivo ficam de fora. */
export function toEngineZones(zones: readonly AcervoInstrumentZone[], paths: Readonly<Record<string, string>>): InstrumentZone[] {
  return zones.flatMap(zone => {
    const path = paths[zone.sha256];
    if (!path) return [];
    const out: InstrumentZone = {
      path, lokey: zone.lokey, hikey: zone.hikey, rootKey: zone.rootKey,
      lovel: zone.lovel, hivel: zone.hivel, tuneCents: zone.tuneCents, gainDb: zone.gainDb,
    };
    if (zone.piece !== undefined) out.piece = zone.piece;
    if (zone.seqPosition !== undefined) out.seqPosition = zone.seqPosition;
    if (zone.seqLength !== undefined) out.seqLength = zone.seqLength;
    if (zone.randLo !== undefined) out.randLo = zone.randLo;
    if (zone.randHi !== undefined) out.randHi = zone.randHi;
    if (zone.loopMode !== undefined) out.loopMode = zone.loopMode;
    if (zone.loopStart !== undefined) out.loopStart = zone.loopStart;
    if (zone.loopEnd !== undefined) out.loopEnd = zone.loopEnd;
    return [out];
  });
}

/** Blobs distintos (por sha256) de um conjunto de zonas, com o maior tamanho informado. */
export function distinctBlobs(zones: readonly AcervoInstrumentZone[]): { sha256: string; bytes: number }[] {
  const blobs = new Map<string, number>();
  for (const zone of zones) {
    if (!zone.sha256) continue;
    blobs.set(zone.sha256, Math.max(blobs.get(zone.sha256) ?? 0, zone.bytes > 0 ? zone.bytes : 0));
  }
  return Array.from(blobs, ([sha256, bytes]) => ({ sha256, bytes }));
}

export type ZoneSelection = 'melodic' | 'drums';

/**
 * Só as zonas que o motor toca (contrato §3), na ordem original: a união das alternativas de cada
 * pad do plano do motor (`planVoiceZones`, espelho de `plan()` em `zones.rs`):
 * - melódicos: por nota 36–83, a camada que contém a velocidade 100 (senão a de maior `hivel`;
 *   sem zona na nota, a de `rootKey` mais próxima);
 * - bateria: por peça do app (pelo `piece` do servidor, com o mapa GM de reserva), uma camada pela
 *   mesma regra;
 * - mais as variações de round-robin dessa zona (até 4), só quando há informação de rotação.
 */
export function selectPlayedZones<Z extends AcervoInstrumentZone>(zones: readonly Z[], mode: ZoneSelection): Z[] {
  const picked = new Set<number>();
  for (const pad of planVoiceZones(mode === 'drums', zones).pads) pad.zones.forEach(i => picked.add(i));
  return zones.filter((_, i) => picked.has(i));
}

export function selectionFor(family: AcervoInstrument['family'] | undefined): ZoneSelection {
  return family === 'drums' ? 'drums' : 'melodic';
}

/** Tamanho real da baixa (blobs distintos das zonas escolhidas). */
export function plannedBytes(zones: readonly AcervoInstrumentZone[], mode: ZoneSelection) {
  return distinctBlobs(selectPlayedZones(zones, mode)).reduce((sum, blob) => sum + blob.bytes, 0);
}

function emptyIndex(): CacheIndex {
  return { version: INDEX_VERSION, blobs: {}, instruments: {} };
}

function parseIndex(raw: string | null): CacheIndex {
  if (!raw) return emptyIndex();
  try {
    const value = JSON.parse(raw) as Partial<CacheIndex>;
    if (value.version !== INDEX_VERSION || typeof value.blobs !== 'object' || typeof value.instruments !== 'object') return emptyIndex();
    return { version: INDEX_VERSION, blobs: { ...value.blobs }, instruments: { ...value.instruments } };
  } catch {
    return emptyIndex();
  }
}

/**
 * Roda `work` com no máximo `limit` em paralelo. Um cancelamento ou uma falha param de agendar
 * itens novos, mas a promessa só termina quando os que já começaram acabaram (`allSettled`): assim
 * nenhum progresso chega depois da rejeição e o índice registra o que de fato baixou.
 */
async function runLimited<T>(items: readonly T[], limit: number, signal: AbortSignal | undefined, work: (item: T) => Promise<void>) {
  let next = 0;
  let failure: unknown;
  const worker = async () => {
    while (failure === undefined && !signal?.aborted && next < items.length) {
      const item = items[next++];
      try {
        await work(item);
      } catch (error) {
        failure ??= error;
      }
    }
  };
  await Promise.allSettled(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  if (signal?.aborted) throw new InstrumentDownloadCancelled();
  if (failure !== undefined) throw failure;
}

export type PrepareOptions = {
  signal?: AbortSignal;
  onProgress?: (progress: InstrumentDownloadProgress) => void;
  /** Quais zonas baixar (padrão: pela família; `all` baixa tudo). */
  selection?: ZoneSelection | 'all';
};

export type InstrumentCacheOptions = {
  client: InstrumentCacheClient;
  download: BlobDownloader;
  store: CacheIndexStore;
  /** Confere se um arquivo do índice ainda existe (o sistema pode limpar o cache). */
  exists?: (path: string) => boolean | Promise<boolean>;
  concurrency?: number;
};

export class InstrumentCache {
  private readonly client: InstrumentCacheClient;
  private readonly download: BlobDownloader;
  private readonly store: CacheIndexStore;
  private readonly exists: (path: string) => boolean | Promise<boolean>;
  private readonly concurrency: number;
  private index: CacheIndex | null = null;
  private loading: Promise<CacheIndex> | null = null;
  private inflight = new Map<string, Promise<string>>();
  /** Último `fingerprint` conhecido de cada item (catálogo do servidor). */
  private readonly latest = new Map<string, string>();
  private writes: Promise<void> = Promise.resolve();

  constructor(options: InstrumentCacheOptions) {
    this.client = options.client;
    this.download = options.download;
    this.store = options.store;
    this.exists = options.exists ?? (() => true);
    this.concurrency = options.concurrency ?? 4;
  }

  async listInstruments(): Promise<AcervoInstrument[]> {
    const instruments = await this.client.listInstruments();
    this.observeCatalog(instruments);
    return instruments;
  }

  /**
   * Guarda o `fingerprint` de cada instrumento do catálogo: um item cujas zonas no índice têm outro
   * fingerprint é buscado de novo no próximo uso (sem rede, o índice continua valendo).
   */
  observeCatalog(instruments: readonly Pick<AcervoInstrument, 'itemId' | 'fingerprint'>[]) {
    for (const instrument of instruments) {
      if (instrument.fingerprint) this.latest.set(instrument.itemId, instrument.fingerprint);
    }
  }

  /** Itens cujos blobs tocados estão todos no índice (sem conferir o disco). */
  async readyItems(): Promise<Set<string>> {
    const index = await this.loadIndex();
    return new Set(Object.entries(index.instruments)
      .filter(([, entry]) => distinctBlobs(selectPlayedZones(entry.zones, selectionFor(entry.family))).every(blob => index.blobs[blob.sha256]))
      .map(([itemId]) => itemId));
  }

  /**
   * Garante os blobs tocados de `itemId` no aparelho e devolve as zonas locais. Uma segunda chamada
   * depois do sucesso não usa a rede; depois de uma falha retoma do que já foi baixado.
   */
  async prepare(itemId: string, options: PrepareOptions = {}): Promise<PreparedInstrument> {
    try {
      return await this.prepareOnce(itemId, options, false);
    } catch (error) {
      if (!isMissingBlob(error) || options.signal?.aborted) throw error;
      // Um blob sumiu do servidor: as zonas do índice estão velhas. Busca de novo uma vez.
      const index = await this.loadIndex();
      const entry = index.instruments[itemId];
      if (entry) {
        entry.stale = true;
        this.persist();
      }
      return this.prepareOnce(itemId, options, true);
    }
  }

  private async prepareOnce(itemId: string, options: PrepareOptions, refetch: boolean): Promise<PreparedInstrument> {
    const { signal, onProgress } = options;
    if (signal?.aborted) throw new InstrumentDownloadCancelled();
    const index = await this.loadIndex();
    const known = index.instruments[itemId];
    const entry = await this.entryFor(itemId, refetch);
    let fromCache = entry === known;
    if (signal?.aborted) throw new InstrumentDownloadCancelled();
    if (!entry.zones.length) throw new Error('Este instrumento não tem amostras tocáveis.');

    const selection = options.selection ?? selectionFor(entry.family);
    const played = selection === 'all' ? entry.zones : selectPlayedZones(entry.zones, selection);
    const blobs = distinctBlobs(played);
    const bytesTotal = blobs.reduce((sum, blob) => sum + blob.bytes, 0);
    const paths: Record<string, string> = {};
    let done = 0;
    let bytesDone = 0;
    // Depois do cancelamento nada mais é reportado (um download em curso ainda pode terminar).
    const report = () => {
      if (signal?.aborted) return;
      onProgress?.({
        done, total: blobs.length, bytesDone, bytesTotal,
        fraction: blobs.length === 0 ? 1 : bytesTotal > 0 ? bytesDone / bytesTotal : done / blobs.length,
      });
    };

    const missing: { sha256: string; bytes: number }[] = [];
    for (const blob of blobs) {
      const path = index.blobs[blob.sha256];
      if (path && await this.exists(path)) {
        paths[blob.sha256] = path;
        done += 1;
        bytesDone += blob.bytes;
      } else {
        if (path) delete index.blobs[blob.sha256];
        missing.push(blob);
      }
    }
    if (missing.length) fromCache = false;
    report();

    await runLimited(missing, this.concurrency, signal, async blob => {
      paths[blob.sha256] = await this.fetchBlob(blob.sha256);
      done += 1;
      bytesDone += blob.bytes;
      report();
    });

    return { itemId, name: entry.name, zones: toEngineZones(played, paths), warnings: entry.warnings, fromCache };
  }

  /**
   * Zonas de `itemId`: as do índice, a menos que estejam velhas (fingerprint do catálogo diferente
   * ou blob 404) ou que `refetch` peça; aí busca no servidor. Sem rede, zonas velhas do índice
   * continuam valendo (exceto com `refetch`).
   */
  private async entryFor(itemId: string, refetch: boolean): Promise<IndexedInstrument> {
    const index = await this.loadIndex();
    const known = index.instruments[itemId];
    const latest = this.latest.get(itemId);
    const outdated = known && (known.stale || latest !== undefined && known.fingerprint !== latest);
    if (known && !outdated && !refetch) return known;
    try {
      return await this.fetchEntry(itemId);
    } catch (error) {
      if (known && !refetch) return known;
      throw error;
    }
  }

  /** Zonas de `itemId` (do índice, ou do servidor sem baixar blobs), para prévia e tamanho real. */
  describe(itemId: string): Promise<IndexedInstrument> {
    return this.entryFor(itemId, false);
  }

  /** Bytes que faltam baixar e o total tocado de `itemId`. */
  async plan(itemId: string): Promise<{ bytes: number; missingBytes: number; zones: number; allZones: number }> {
    const entry = await this.describe(itemId);
    const index = await this.loadIndex();
    const played = selectPlayedZones(entry.zones, selectionFor(entry.family));
    const blobs = distinctBlobs(played);
    return {
      bytes: blobs.reduce((sum, blob) => sum + blob.bytes, 0),
      missingBytes: blobs.filter(blob => !index.blobs[blob.sha256]).reduce((sum, blob) => sum + blob.bytes, 0),
      zones: played.length,
      allZones: entry.zones.length,
    };
  }

  /** Caminho local já conhecido de um blob (sem rede), ou null. */
  async localBlob(sha256: string): Promise<string | null> {
    const index = await this.loadIndex();
    const path = index.blobs[sha256];
    return path && await this.exists(path) ? path : null;
  }

  /** Esquece um instrumento (as zonas voltam a ser pedidas ao servidor; os blobs ficam). */
  async forget(itemId: string) {
    const index = await this.loadIndex();
    delete index.instruments[itemId];
    this.persist();
    await this.writes;
  }

  /** Espera as gravações pendentes do índice (testes e encerramento). */
  flush(): Promise<void> {
    return this.writes;
  }

  private async fetchEntry(itemId: string): Promise<IndexedInstrument> {
    const fetched = await this.client.instrumentZones(itemId);
    const entry: IndexedInstrument = {
      name: fetched.name, family: fetched.family, zones: fetched.zones.filter(zone => zone.sha256), warnings: fetched.warnings,
    };
    if (fetched.fingerprint) {
      entry.fingerprint = fetched.fingerprint;
      this.latest.set(itemId, fetched.fingerprint);
    }
    if (entry.zones.length) {
      const index = await this.loadIndex();
      index.instruments[itemId] = entry;
      this.persist();
    }
    return entry;
  }

  private fetchBlob(sha256: string): Promise<string> {
    const pending = this.inflight.get(sha256);
    if (pending) return pending;
    const job = this.download(this.client.blobUrl(sha256), this.client.headers(), blobCacheKey(sha256))
      .then(async path => {
        const index = await this.loadIndex();
        index.blobs[sha256] = path;
        this.persist();
        return path;
      })
      .finally(() => this.inflight.delete(sha256));
    this.inflight.set(sha256, job);
    return job;
  }

  private loadIndex(): Promise<CacheIndex> {
    if (this.index) return Promise.resolve(this.index);
    this.loading ??= this.store.load().catch(() => null).then(raw => {
      this.index = parseIndex(raw);
      return this.index;
    });
    return this.loading;
  }

  private persist() {
    const snapshot = JSON.stringify(this.index ?? emptyIndex());
    this.writes = this.writes.then(() => this.store.save(snapshot)).catch(() => {});
  }
}

/** Famílias do servidor que cada instrumento do Sarau aceita (`docs/instrument-zones.md` §3). */
export const COMPATIBLE_FAMILIES = {
  keys: ['keys', 'mallets', 'winds', 'orchestral', 'other'],
  strings: ['strings', 'bass'],
  drums: ['drums'],
} as const satisfies Record<'keys' | 'strings' | 'drums', readonly AcervoInstrument['family'][]>;

export type SarauInstrumentKind = keyof typeof COMPATIBLE_FAMILIES;

export function compatibleInstruments(kind: SarauInstrumentKind, instruments: readonly AcervoInstrument[]): AcervoInstrument[] {
  const families: readonly string[] = COMPATIBLE_FAMILIES[kind];
  return instruments
    .filter(instrument => families.includes(instrument.family) && instrument.zoneCount > 0)
    .sort((a, b) => families.indexOf(a.family) - families.indexOf(b.family) || a.name.localeCompare(b.name, 'pt-BR'));
}
