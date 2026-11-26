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

type IndexedInstrument = { name: string; family?: AcervoInstrument['family']; zones: AcervoInstrumentZone[]; warnings: string[] };
type CacheIndex = { version: 1; blobs: Record<string, string>; instruments: Record<string, IndexedInstrument> };

export class InstrumentDownloadCancelled extends Error {
  constructor() {
    super('Download cancelado.');
    this.name = 'AbortError';
  }
}

export const INSTRUMENT_BLOB_CACHE_PREFIX = 'acervo-blob:';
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
export const FIRST_PLAYED_NOTE = 36;
export const LAST_PLAYED_NOTE = 83;
/** Velocidades das duas camadas da bateria (média e forte). */
export const DRUM_LAYER_VELOCITIES = [80, 115] as const;
const APP_PIECES = ['kick', 'snare', 'closedHat', 'openHat', 'floorTom', 'rackTom', 'clap', 'crash'] as const;
const GM_PIECE_NOTES: readonly (readonly number[])[] = [[36], [38], [42], [46], [41, 43], [45, 48, 50], [39, 37], [49, 57]];

const sameSlot = (a: AcervoInstrumentZone, b: AcervoInstrumentZone) =>
  a.lokey === b.lokey && a.hikey === b.hikey && a.lovel === b.lovel && a.hivel === b.hivel;

/** A zona que a regra do motor escolhe para `note` (contrato §2): cobre a nota e a velocidade, maior `hivel`. */
function engineZone(zones: readonly AcervoInstrumentZone[], note: number, velocity: number): AcervoInstrumentZone | null {
  let best: AcervoInstrumentZone | null = null;
  for (const zone of zones) {
    if (note < zone.lokey || note > zone.hikey || velocity < zone.lovel || velocity > zone.hivel) continue;
    if (!best || zone.hivel > best.hivel) best = zone;
  }
  return best;
}

function nearestRoot(zones: readonly AcervoInstrumentZone[], note: number): AcervoInstrumentZone | null {
  let best: AcervoInstrumentZone | null = null;
  for (const zone of zones) if (!best || Math.abs(zone.rootKey - note) < Math.abs(best.rootKey - note)) best = zone;
  return best;
}

function nearestLayer(zones: readonly AcervoInstrumentZone[], velocity: number): AcervoInstrumentZone | null {
  let best: AcervoInstrumentZone | null = null;
  for (const zone of zones) {
    const distance = Math.abs((zone.lovel + zone.hivel) / 2 - velocity);
    if (!best || distance < Math.abs((best.lovel + best.hivel) / 2 - velocity)) best = zone;
  }
  return best;
}

/**
 * Só as zonas que o app toca (contrato §3), na ordem original:
 * - melódicos: por nota 36–83, a zona da regra de velocidade 100 (ou a de `rootKey` mais próxima),
 *   mais as variações de round-robin dela (mesma tecla e velocidade);
 * - bateria: por peça do app (pelo `piece` do servidor, com o mapa GM de reserva), uma tecla
 *   (a mais baixa da peça), as camadas média (~80) e forte (~115) e as variações de round-robin.
 */
export function selectPlayedZones(zones: readonly AcervoInstrumentZone[], mode: ZoneSelection): AcervoInstrumentZone[] {
  const picked = new Set<AcervoInstrumentZone>();
  const addWithSiblings = (zone: AcervoInstrumentZone | null, pool: readonly AcervoInstrumentZone[]) => {
    if (!zone) return;
    for (const candidate of pool) if (candidate === zone || sameSlot(candidate, zone)) picked.add(candidate);
  };
  if (mode === 'melodic') {
    for (let note = FIRST_PLAYED_NOTE; note <= LAST_PLAYED_NOTE; note++) {
      addWithSiblings(engineZone(zones, note, 100) ?? nearestRoot(zones, note), zones);
    }
  } else {
    APP_PIECES.forEach((piece, index) => {
      let pool = zones.filter(zone => zone.piece === piece);
      if (!pool.length) {
        const unlabeled = zones.filter(zone => !zone.piece);
        const note = GM_PIECE_NOTES[index].find(n => unlabeled.some(zone => n >= zone.lokey && n <= zone.hikey));
        if (note === undefined) return;
        pool = unlabeled.filter(zone => note >= zone.lokey && note <= zone.hikey);
      }
      const key = Math.min(...pool.map(zone => zone.lokey));
      const onKey = pool.filter(zone => zone.lokey === key);
      for (const velocity of DRUM_LAYER_VELOCITIES) {
        addWithSiblings(engineZone(onKey, key, velocity) ?? nearestLayer(onKey, velocity), onKey);
      }
    });
  }
  return zones.filter(zone => picked.has(zone));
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

async function runLimited<T>(items: readonly T[], limit: number, signal: AbortSignal | undefined, work: (item: T) => Promise<void>) {
  let next = 0;
  let failure: unknown;
  const worker = async () => {
    while (failure === undefined && next < items.length) {
      if (signal?.aborted) throw new InstrumentDownloadCancelled();
      const item = items[next++];
      try {
        await work(item);
      } catch (error) {
        failure ??= error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  if (failure !== undefined) throw failure;
  if (signal?.aborted) throw new InstrumentDownloadCancelled();
}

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
  private writes: Promise<void> = Promise.resolve();

  constructor(options: InstrumentCacheOptions) {
    this.client = options.client;
    this.download = options.download;
    this.store = options.store;
    this.exists = options.exists ?? (() => true);
    this.concurrency = options.concurrency ?? 4;
  }

  listInstruments(): Promise<AcervoInstrument[]> {
    return this.client.listInstruments();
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
  async prepare(itemId: string, options: {
    signal?: AbortSignal;
    onProgress?: (progress: InstrumentDownloadProgress) => void;
    /** Quais zonas baixar (padrão: pela família; `all` baixa tudo). */
    selection?: ZoneSelection | 'all';
  } = {}): Promise<PreparedInstrument> {
    const { signal, onProgress } = options;
    if (signal?.aborted) throw new InstrumentDownloadCancelled();
    const index = await this.loadIndex();
    let entry = index.instruments[itemId];
    let fromCache = Boolean(entry);
    if (!entry) {
      entry = await this.fetchEntry(itemId);
      if (signal?.aborted) throw new InstrumentDownloadCancelled();
    }
    if (!entry.zones.length) throw new Error('Este instrumento não tem amostras tocáveis.');

    const selection = options.selection ?? selectionFor(entry.family);
    const played = selection === 'all' ? entry.zones : selectPlayedZones(entry.zones, selection);
    const blobs = distinctBlobs(played);
    const bytesTotal = blobs.reduce((sum, blob) => sum + blob.bytes, 0);
    const paths: Record<string, string> = {};
    let done = 0;
    let bytesDone = 0;
    const report = () => onProgress?.({
      done, total: blobs.length, bytesDone, bytesTotal,
      fraction: blobs.length === 0 ? 1 : bytesTotal > 0 ? bytesDone / bytesTotal : done / blobs.length,
    });

    const missing: { sha256: string; bytes: number }[] = [];
    for (const blob of blobs) {
      const known = index.blobs[blob.sha256];
      if (known && await this.exists(known)) {
        paths[blob.sha256] = known;
        done += 1;
        bytesDone += blob.bytes;
      } else {
        if (known) delete index.blobs[blob.sha256];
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

  /** Zonas de `itemId` (do índice, ou do servidor sem baixar blobs), para prévia e tamanho real. */
  async describe(itemId: string): Promise<IndexedInstrument> {
    const index = await this.loadIndex();
    return index.instruments[itemId] ?? this.fetchEntry(itemId);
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
