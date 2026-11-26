/**
 * Regras puras do navegador da biblioteca (sem React Native), para DJ, Pads, Estúdio e Instrumentos:
 * abas de fonte, aba inicial, seções do Vitrola, filtros do Acervo, paginação e envio ao Acervo.
 */
import { formatBpm as formatTempo, formatDuration as formatClock, formatKey } from '../ui/format.ts';
import { camelotOf, keyName, NOTES } from './keys.ts';
import type { LibraryCatalogItemType, LibraryCollection, LibrarySourceId, LibraryTrack, LibraryTrackPage } from './types';

/** Quem abriu o navegador. Cada modo lembra a última fonte usada. */
export type BrowserMode = 'dj' | 'pads' | 'studio' | 'instruments';
export type BrowserSourceId = Exclude<LibrarySourceId, 'demo'> | 'demo';

export const SOURCE_TITLES: Record<LibrarySourceId, string> = {
  demo: 'Demonstração', vitrola: 'Vitrola', acervo: 'Acervo', device: 'Neste aparelho',
};

export type SourceTab = {
  id: LibrarySourceId;
  label: string;
  /** Pareado (ou local). Sem pareamento a aba continua visível, com o estado vazio "Parear". */
  paired: boolean;
};

export type SourceContext = {
  demo: boolean;
  vitrolaPaired: boolean;
  acervoPaired: boolean;
  acervoOnly?: boolean;
};

/** Abas sempre visíveis: Vitrola, Acervo, Neste aparelho (só Acervo quando `acervoOnly`). */
export function sourceTabs(context: SourceContext): SourceTab[] {
  if (context.demo) return [{ id: 'demo', label: SOURCE_TITLES.demo, paired: true }];
  if (context.acervoOnly) return [{ id: 'acervo', label: SOURCE_TITLES.acervo, paired: context.acervoPaired }];
  return [
    { id: 'vitrola', label: SOURCE_TITLES.vitrola, paired: context.vitrolaPaired },
    { id: 'acervo', label: SOURCE_TITLES.acervo, paired: context.acervoPaired },
    { id: 'device', label: SOURCE_TITLES.device, paired: true },
  ];
}

/** Ordem de preferência quando não há última fonte: DJ começa no Vitrola; o resto, no Acervo de sons. */
export function sourcePreference(mode: BrowserMode, samplesOnly = false): LibrarySourceId[] {
  return mode === 'dj' && !samplesOnly ? ['vitrola', 'acervo', 'device'] : ['acervo', 'vitrola', 'device'];
}

/**
 * Aba inicial: a última usada neste modo (se ainda existe e está pareada); senão a primeira fonte
 * pareada na ordem do modo; senão a primeira da ordem (mostra o convite para parear).
 * "Neste aparelho" só vira padrão quando foi a última escolha, porque começa vazio.
 */
export function defaultSource(tabs: readonly SourceTab[], mode: BrowserMode, lastUsed?: LibrarySourceId | null, samplesOnly = false): LibrarySourceId {
  if (tabs.length === 1) return tabs[0].id;
  const usable = (id: LibrarySourceId | null | undefined) => tabs.find(tab => tab.id === id && tab.paired);
  if (usable(lastUsed)) return lastUsed as LibrarySourceId;
  const order = sourcePreference(mode, samplesOnly).filter(id => id !== 'device');
  return order.find(id => usable(id)) ?? order.find(id => tabs.some(tab => tab.id === id)) ?? tabs[0].id;
}

export function parseSourcePrefs(raw: string | null | undefined): Partial<Record<BrowserMode, LibrarySourceId>> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Partial<Record<BrowserMode, LibrarySourceId>> = {};
    for (const mode of ['dj', 'pads', 'studio', 'instruments'] as const) {
      const value = (parsed as Record<string, unknown>)[mode];
      if (value === 'vitrola' || value === 'acervo' || value === 'device') result[mode] = value;
    }
    return result;
  } catch {
    return {};
  }
}

// ---- Vitrola ---------------------------------------------------------------------------------

export type VitrolaSectionId = 'recent' | 'random' | 'albums' | 'playlists';
export type VitrolaSection =
  | { id: 'recent' | 'random'; title: string; kind: 'tracks'; tracks: LibraryTrack[]; error?: string }
  | { id: 'albums' | 'playlists'; title: string; kind: 'collections'; collections: LibraryCollection[]; error?: string };

type Settled<T> = { status: 'fulfilled'; value: T } | { status: 'rejected'; reason: unknown };
export type VitrolaHomeInput = {
  recent: Settled<LibraryTrack[]>;
  random: Settled<LibraryTrack[]>;
  albums: Settled<LibraryCollection[]>;
  playlists: Settled<LibraryCollection[]>;
};

const reason = (value: Settled<unknown>, fallback: string) =>
  value.status === 'rejected' ? (value.reason instanceof Error ? value.reason.message : fallback) : undefined;

/**
 * Tela inicial do Vitrola: Recentes, Aleatórias, Álbuns, Playlists. Seção vazia some; seção com
 * erro fica com a mensagem (e o botão de tentar de novo). Se tudo falhou, lança o primeiro erro.
 */
export function vitrolaSections(input: VitrolaHomeInput): VitrolaSection[] {
  const all = [input.recent, input.random, input.albums, input.playlists];
  if (all.every(result => result.status === 'rejected')) {
    throw (input.recent as { reason: unknown }).reason;
  }
  const sections: VitrolaSection[] = [];
  const tracks = (id: 'recent' | 'random', title: string, value: Settled<LibraryTrack[]>) => {
    const list = value.status === 'fulfilled' ? value.value : [];
    const error = reason(value, `Não foi possível carregar ${title.toLowerCase()}.`);
    if (list.length || error) sections.push({ id, title, kind: 'tracks', tracks: list, error });
  };
  const collections = (id: 'albums' | 'playlists', title: string, value: Settled<LibraryCollection[]>) => {
    const list = value.status === 'fulfilled' ? value.value : [];
    // O gateway pareado bloqueia playlists: sem erro visível nesse caso (lista vazia some).
    const error = reason(value, `Não foi possível carregar ${title.toLowerCase()}.`);
    if (list.length || error) sections.push({ id, title, kind: 'collections', collections: list, error });
  };
  tracks('recent', 'Recentes', input.recent);
  tracks('random', 'Aleatórias', input.random);
  collections('albums', 'Álbuns', input.albums);
  collections('playlists', 'Playlists', input.playlists);
  return sections;
}

/** Detalhe do cabeçalho de uma seção de coleções: `24 álbuns`, `1 playlist`. */
export function collectionCountLabel(kind: 'albums' | 'playlists', count: number): string {
  const [one, many] = kind === 'albums' ? ['álbum', 'álbuns'] : ['playlist', 'playlists'];
  return `${formatCount(count)} ${count === 1 ? one : many}`;
}

// ---- Acervo ----------------------------------------------------------------------------------

export type AcervoChip = 'all' | 'sample' | 'loop' | 'kit' | 'ir';
export const ACERVO_CHIPS: { id: AcervoChip; label: string }[] = [
  { id: 'all', label: 'Tudo' },
  { id: 'sample', label: 'Samples' },
  { id: 'loop', label: 'Loops' },
  { id: 'kit', label: 'Kits e instrumentos' },
  { id: 'ir', label: 'IRs' },
];
const CHIP_TYPES: Record<Exclude<AcervoChip, 'all'>, LibraryCatalogItemType[]> = {
  sample: ['sample'], loop: ['loop'], kit: ['kit', 'instrument'], ir: ['ir'],
};
const BROWSABLE: LibraryCatalogItemType[] = ['sample', 'loop', 'kit', 'instrument', 'ir'];

/** Valor do parâmetro `type` de `GET /v1/items`. `samplesOnly` trava em samples. */
export function acervoTypeParam(chip: AcervoChip, samplesOnly = false): string {
  if (samplesOnly) return 'sample';
  return (chip === 'all' ? BROWSABLE : CHIP_TYPES[chip]).join(',');
}

export type CatalogCounts = Partial<Record<LibraryCatalogItemType, number>>;

/** Quantos itens o chip cobre num conjunto de contagens (pack ou total do Acervo). */
export function chipCount(counts: CatalogCounts | undefined, chip: AcervoChip): number {
  if (!counts) return 0;
  const types = chip === 'all' ? BROWSABLE : CHIP_TYPES[chip];
  return types.reduce((sum, type) => sum + (counts[type] ?? 0), 0);
}

export function totalCounts(packs: readonly LibraryCollection[]): CatalogCounts {
  const total: CatalogCounts = {};
  for (const pack of packs) {
    for (const [type, count] of Object.entries(pack.countsByType ?? {}) as [LibraryCatalogItemType, number][]) {
      total[type] = (total[type] ?? 0) + (count ?? 0);
    }
  }
  return total;
}

const fold = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** Packs que casam com a busca (nome/autor) e têm itens do tipo do chip; maiores primeiro no empate. */
export function filterPacks(packs: readonly LibraryCollection[], query: string, chip: AcervoChip): LibraryCollection[] {
  const words = fold(query.trim()).split(/\s+/).filter(Boolean);
  return packs.filter(pack => {
    if (chip !== 'all' && pack.countsByType && chipCount(pack.countsByType, chip) === 0) return false;
    const text = fold(`${pack.title} ${pack.author ?? ''}`);
    return words.every(word => text.includes(word));
  });
}

const COUNT_WORDS: [LibraryCatalogItemType, string, string][] = [
  ['sample', 'sample', 'samples'], ['loop', 'loop', 'loops'], ['kit', 'kit', 'kits'],
  ['instrument', 'instrumento', 'instrumentos'], ['ir', 'IR', 'IRs'], ['preset', 'preset', 'presets'],
  ['midi', 'MIDI', 'MIDIs'], ['kontakt', 'Kontakt', 'Kontakt'],
];
const LICENSE_LABELS: Record<string, string> = {
  cc0: 'CC0', 'cc-by': 'CC BY', 'royalty-free': 'Livre de royalties', personal: 'Uso pessoal', unknown: 'Licença desconhecida',
};
export const formatCount = (value: number) => value.toLocaleString('pt-BR');

export function licenseLabel(license?: string): string | undefined {
  if (!license) return undefined;
  return LICENSE_LABELS[license.toLowerCase()] ?? license;
}

/** "120 samples · 4 loops · 1 instrumento" (só tipos presentes). */
export function countsLine(counts: CatalogCounts | undefined): string {
  if (!counts) return '';
  return COUNT_WORDS.flatMap(([type, one, many]) => {
    const n = counts[type] ?? 0;
    return n ? [`${formatCount(n)} ${n === 1 ? one : many}`] : [];
  }).join(' · ');
}

/** Linha de detalhes de um pack: autor · licença. */
export function packByline(pack: LibraryCollection): string {
  return [pack.author, licenseLabel(pack.license)].filter(Boolean).join(' · ');
}

// ---- BPM e tom ---------------------------------------------------------------------------------

export type BpmRange = { id: string; label: string; min?: number; max?: number };
export const BPM_RANGES: BpmRange[] = [
  { id: 'any', label: 'Qualquer BPM' },
  { id: 'slow', label: 'Até 90', max: 90 },
  { id: 'mid', label: '90–110', min: 90, max: 110 },
  { id: 'house', label: '110–130', min: 110, max: 130 },
  { id: 'fast', label: '130–150', min: 130, max: 150 },
  { id: 'faster', label: '150+', min: 150 },
];

export type KeyOption = { id: string; label: string; a11y: string; key?: string; scale?: 'major' | 'minor'; camelot?: string };
const camelotOrder = (code: string) => Number(code.slice(0, -1)) * 2 + (code.endsWith('B') ? 1 : 0);
/** "Qualquer tom" + 24 tons na ordem da roda Camelot (1A, 1B, 2A…), cada um com o nome: `Lá menor · 8A`. */
export const KEY_OPTIONS: KeyOption[] = [
  { id: 'any', label: 'Qualquer tom', a11y: 'Qualquer tom' },
  ...NOTES.flatMap(note => (['minor', 'major'] as const).map(scale => {
    const camelot = camelotOf(note, scale);
    const name = keyName(note, scale);
    return { id: `${note}:${scale}`, label: formatKey(name, camelot), a11y: `Tom: ${name}, Camelot ${camelot}`, key: note, scale, camelot };
  })).sort((a, b) => camelotOrder(a.camelot) - camelotOrder(b.camelot)),
];

export type AcervoFilters = { chip: AcervoChip; bpm: string; key: string };
export const NO_FILTERS: AcervoFilters = { chip: 'all', bpm: 'any', key: 'any' };

/** Parâmetros de `GET /v1/items` para busca, pack, tipo, BPM e tom. */
export function acervoItemQuery(input: { query?: string; pack?: string; filters: AcervoFilters; samplesOnly?: boolean; cursor?: string; limit?: number }) {
  const bpm = BPM_RANGES.find(range => range.id === input.filters.bpm);
  const key = KEY_OPTIONS.find(option => option.id === input.filters.key);
  const q = input.query?.trim();
  return {
    q: q || undefined,
    type: acervoTypeParam(input.filters.chip, input.samplesOnly),
    pack: input.pack,
    bpmMin: bpm?.min,
    bpmMax: bpm?.max,
    key: key?.key,
    scale: key?.scale,
    sort: 'name' as const,
    limit: input.limit ?? 60,
    cursor: input.cursor,
  };
}

/** `Buscando “loop” · 115–125 BPM (ou o número no nome)` quando o Acervo leu um andamento na busca. */
export function interpretedLabel(interpreted: { text: string; bpmMin?: number; bpmMax?: number; strict: boolean } | undefined): string | undefined {
  if (!interpreted || interpreted.bpmMin === undefined || interpreted.bpmMax === undefined) return undefined;
  const range = `${Math.round(interpreted.bpmMin)}–${Math.round(interpreted.bpmMax)} BPM${interpreted.strict ? '' : ' (ou o número no nome)'}`;
  const words = interpreted.text.trim();
  return words ? `Buscando “${words}” · ${range}` : `Buscando ${range}`;
}

/** Filtros ativos além do tipo (para o selo do botão "Filtros"). */
export function activeFilterCount(filters: AcervoFilters): number {
  return Number(filters.bpm !== 'any') + Number(filters.key !== 'any');
}

/** O navegador mostra a lista de packs (tela inicial do Acervo) ou a de sons. */
export function acervoShowsPacks(input: { query: string; pack?: string | null; filters: AcervoFilters; view: 'packs' | 'sounds' }): boolean {
  return !input.pack && input.view === 'packs' && !input.query.trim() && activeFilterCount(input.filters) === 0;
}

// ---- Linhas padronizadas -----------------------------------------------------------------------

const TYPE_BADGES: Partial<Record<LibraryCatalogItemType, string>> = {
  sample: 'Sample', loop: 'Loop', kit: 'Kit', instrument: 'Instrumento', ir: 'IR', preset: 'Preset', midi: 'MIDI', kontakt: 'Kontakt',
};

export function typeBadge(track: LibraryTrack): string {
  if (track.itemType) return TYPE_BADGES[track.itemType] ?? track.itemType;
  if (track.recording) return 'Gravação';
  return track.source === 'device' ? 'Arquivo' : track.source === 'acervo' ? 'Som' : 'Faixa';
}

/** Itens que viram áudio num deck, pad ou faixa. Kits e instrumentos (SFZ) abrem em Instrumentos. */
export function isPlayable(track: LibraryTrack): boolean {
  return !track.itemType || track.itemType === 'sample' || track.itemType === 'loop' || track.itemType === 'ir';
}

/** Duração no formato único do app (`0:09`, `3:42`); nada quando desconhecida. Menos de 1 s vira `0:01`, nunca `0:00`. */
export function formatDuration(seconds?: number): string | undefined {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return undefined;
  return formatClock(Math.max(1, seconds));
}

/** `124,0 BPM` (mesmo formato do deck); nada quando o BPM não é confiável ou não existe. */
export function formatBpm(bpm?: number): string | undefined {
  if (!bpm || !Number.isFinite(bpm)) return undefined;
  return formatTempo(bpm);
}

/** `Lá menor · 8A` (ou só o Camelot quando o nome não é conhecido). */
export function trackKeyLabel(track: LibraryTrack): string | undefined {
  if (!track.key && !track.keyName) return undefined;
  return formatKey(track.keyName, track.key) || undefined;
}

export function formatBytes(bytes?: number): string | undefined {
  if (!bytes || bytes <= 0) return undefined;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1).replace('.', ',')} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1).replace('.', ',')} GB`;
}

/** Linha de metadados igual em todas as fontes: BPM · tom · duração · pack/artista. */
export function trackMetaParts(track: LibraryTrack): string[] {
  const origin = track.source === 'acervo' ? track.packName
    : track.source === 'device' ? formatBytes(track.bytes) ?? track.fileFormat?.toUpperCase()
      : [track.artist, track.album].filter(Boolean).join(' — ') || undefined;
  return [formatBpm(track.bpm), trackKeyLabel(track), formatDuration(track.durationSecs), origin].filter((part): part is string => !!part);
}

export function trackA11yLabel(track: LibraryTrack): string {
  return [track.title, typeBadge(track), ...trackMetaParts(track)].join(', ');
}

/** Onde começar e quanto ouvir na prévia: sons curtos inteiros; músicas a partir de ~¼. */
export function previewWindow(track: LibraryTrack): { startSecs: number; maxSecs: number } {
  const duration = track.durationSecs ?? 0;
  if (track.source !== 'vitrola' || duration < 45) return { startSecs: 0, maxSecs: 15 };
  return { startSecs: Math.round(Math.min(60, duration * 0.25)), maxSecs: 20 };
}

// ---- Paginação ---------------------------------------------------------------------------------

export const trackKey = (track: LibraryTrack) => `${track.source}:${track.id}`;

/** Junta uma página nova sem repetir itens; um cursor que não anda encerra a paginação. */
export function mergePage(previous: { tracks: LibraryTrack[] }, next: LibraryTrackPage, cursor: string | null) {
  const keys = new Set(previous.tracks.map(trackKey));
  const added = next.tracks.filter(track => {
    const key = trackKey(track);
    if (keys.has(key)) return false;
    keys.add(key);
    return true;
  });
  const stuck = next.nextCursor !== null && (next.nextCursor === cursor || added.length === 0);
  return { tracks: [...previous.tracks, ...added], nextCursor: stuck ? null : next.nextCursor };
}

/** "Nenhum resultado" com uma sugestão do que mudar. */
export function emptySuggestion(input: { query: string; filters?: AcervoFilters; pack?: boolean; source: LibrarySourceId }): string {
  if (input.filters && activeFilterCount(input.filters) > 0) return 'Tente outro BPM ou tom, ou limpe os filtros.';
  if (input.filters && input.filters.chip !== 'all') return 'Tente “Tudo” em vez de um tipo só.';
  if (input.query.trim()) {
    return input.pack ? 'Busque fora deste pack ou use uma palavra mais curta.'
      : input.source === 'vitrola' ? 'Confira a grafia ou busque pelo artista ou álbum.' : 'Use uma palavra mais curta, como “kick” ou “pad”.';
  }
  return input.source === 'acervo' ? 'Importe sons no homelab ou envie um arquivo deste aparelho.' : 'Volte mais tarde ou escolha outra fonte.';
}

// ---- Neste aparelho e envio ao Acervo -----------------------------------------------------------

const AUDIO_MIME: Record<string, string> = {
  wav: 'audio/wav', wave: 'audio/wav', aif: 'audio/aiff', aiff: 'audio/aiff', flac: 'audio/flac', mp3: 'audio/mpeg',
  m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/opus', caf: 'audio/x-caf', alac: 'audio/mp4',
};

export const extensionOf = (name: string) => (/\.([a-z0-9]+)$/i.exec(name)?.[1] ?? '').toLowerCase();

export function audioMime(name: string, reported?: string | null): string | undefined {
  if (reported && reported.startsWith('audio/')) return reported;
  return AUDIO_MIME[extensionOf(name)];
}

export const isAudioFile = (name: string, reported?: string | null) => audioMime(name, reported) !== undefined;

const stripExtension = (name: string) => name.replace(/\.[a-z0-9]+$/i, '');

/** Item da fonte "Neste aparelho" a partir de um arquivo copiado para a pasta do app. */
export function localTrack(file: { uri: string; name: string; size?: number | null; mimeType?: string | null }): LibraryTrack {
  return {
    id: file.uri, source: 'device', title: stripExtension(file.name) || file.name, localUri: file.uri,
    fileFormat: extensionOf(file.name) || undefined, bytes: file.size ?? undefined,
    mimeType: audioMime(file.name, file.mimeType), coverSeed: `device:${file.name}`,
  };
}

const RECORDING_MODES: Record<string, string> = {
  dj: 'DJ', pads: 'Pads', instrumentos: 'Instrumentos', codigo: 'Código', estudio: 'Estúdio', master: 'Gravação',
};

/**
 * Gravação do Sarau (`documents/recordings/sarau-<modo>-<yyyyMMdd-HHmmss>.wav`) como item de
 * "Neste aparelho": título "DJ · 26/11 14:03", tipo Gravação, usável como sample ou faixa.
 */
export function recordingTrack(file: { uri: string; name: string; size?: number | null; modified?: number | null; durationSecs?: number | null }): LibraryTrack {
  const match = /^sarau-([a-z0-9-]+?)-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})\d{2}(?:-\d{3})?\.wav$/i.exec(file.name);
  const mode = match ? RECORDING_MODES[match[1]] ?? match[1][0].toUpperCase() + match[1].slice(1) : 'Gravação';
  const when = match ? `${match[4]}/${match[3]} ${match[5]}:${match[6]}`
    : file.modified ? new Date(file.modified).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).replace(',', '') : '';
  return {
    id: file.uri, source: 'device', title: when ? `${mode} · ${when}` : stripExtension(file.name) || file.name, localUri: file.uri,
    fileFormat: 'wav', bytes: file.size ?? undefined, mimeType: 'audio/wav', recording: true,
    durationSecs: file.durationSecs ?? undefined, coverSeed: `recording:${file.name}`,
  };
}

/** Nome de arquivo seguro para a pasta local (sem barras nem caracteres de controle). */
export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop()?.replace(/[\u0000-\u001f<>:"|?*]/g, '').trim() ?? '';
  return base && base !== '.' && base !== '..' ? base.slice(0, 120) : `som-${Date.now()}.wav`;
}

export type ImportLicense = 'cc0' | 'cc-by' | 'royalty-free' | 'personal' | 'unknown';
export const IMPORT_LICENSES: { id: ImportLicense; label: string }[] = [
  { id: 'personal', label: 'Uso pessoal' },
  { id: 'cc0', label: 'CC0' },
  { id: 'cc-by', label: 'CC BY' },
  { id: 'royalty-free', label: 'Livre de royalties' },
  { id: 'unknown', label: 'Não sei' },
];
export type ImportKind = 'auto' | 'sample' | 'loop' | 'ir';
export const IMPORT_KINDS: { id: ImportKind; label: string }[] = [
  { id: 'auto', label: 'Detectar' }, { id: 'sample', label: 'Sample' }, { id: 'loop', label: 'Loop' }, { id: 'ir', label: 'IR' },
];

export type ImportForm = {
  pack: string;
  license: ImportLicense;
  kind: ImportKind;
  attribution?: string;
  author?: string;
  tags?: string;
};
export const DEFAULT_IMPORT_PACK = 'Neste aparelho';

export type ImportRequest = {
  url: string;
  fieldName: 'file';
  mimeType?: string;
  headers: Record<string, string>;
  /** Campos de texto do multipart (contrato de `server/src/routes/imports.rs`). */
  parameters: Record<string, string>;
};

/** Monta o `POST /v1/imports` multipart (`file` + campos de texto). Lança se faltar a atribuição de CC BY. */
export function buildImportRequest(connection: { baseUrl: string; token: string }, file: { name: string; mimeType?: string | null }, form: ImportForm): ImportRequest {
  const base = new URL(connection.baseUrl);
  if (base.protocol !== 'https:') throw new Error('O servidor Sarau precisa de HTTPS.');
  const attribution = form.attribution?.trim();
  if (form.license === 'cc-by' && !attribution) throw new Error('CC BY exige a atribuição (quem fez o som).');
  const parameters: Record<string, string> = {
    pack: form.pack.trim().slice(0, 120) || DEFAULT_IMPORT_PACK,
    license: form.license,
  };
  if (form.kind !== 'auto') parameters.type = form.kind;
  if (attribution) parameters.attribution = attribution.slice(0, 400);
  const author = form.author?.trim();
  if (author) parameters.author = author.slice(0, 120);
  const tags = form.tags?.split(',').map(tag => tag.trim().toLowerCase()).filter(Boolean).slice(0, 16).join(',');
  if (tags) parameters.tags = tags;
  return {
    url: new URL('/v1/imports', base.origin).toString(),
    fieldName: 'file',
    mimeType: audioMime(file.name, file.mimeType),
    headers: { Authorization: `Bearer ${connection.token}` },
    parameters,
  };
}

/** Mensagem em pt-BR para a resposta do `POST /v1/imports`. */
export function importOutcome(status: number, body: string): { ok: boolean; message: string; importId?: string; packId?: string } {
  let parsed: {
    importId?: string; packId?: string; message?: string; error?: string;
    items?: unknown[]; errors?: ({ message?: string; error?: string } | string)[];
  } = {};
  try {
    parsed = JSON.parse(body) as typeof parsed;
  } catch { /* corpo não-JSON */ }
  if (status === 202 || status === 200 || status === 201) {
    const first = parsed.errors?.[0];
    if (Array.isArray(parsed.items) && parsed.items.length === 0 && first) {
      const detail = typeof first === 'string' ? first : first.message ?? first.error;
      return { ok: false, message: `O Acervo não reconheceu o arquivo${detail ? `: ${detail}` : '.'}` };
    }
    return { ok: true, importId: parsed.importId, packId: parsed.packId, message: 'Enviado ao Acervo. O homelab analisa BPM e tom em seguida.' };
  }
  if (status === 401 || status === 403) return { ok: false, message: 'Só aparelhos do dono do Acervo podem enviar sons. Pareie de novo como dono.' };
  if (status === 413) return { ok: false, message: 'O arquivo passou do limite de envio do Acervo.' };
  if (status === 400 && parsed.error === 'invalid_license') return { ok: false, message: 'Licença inválida para o Acervo.' };
  return { ok: false, message: `O Acervo não aceitou o envio (HTTP ${status}).` };
}
