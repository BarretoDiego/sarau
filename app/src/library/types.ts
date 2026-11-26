/** `device` = arquivos escolhidos neste aparelho ("Neste aparelho"). `demo` só no modo demonstração. */
export type LibrarySourceId = 'demo' | 'vitrola' | 'acervo' | 'device';
/** Tipos de áudio tocável do Acervo (o que DJ e Pads carregam direto). */
export type LibraryItemFilter = 'sample' | 'loop';
export type LibraryCatalogItemType = LibraryItemFilter | 'kit' | 'instrument' | 'preset' | 'ir' | 'midi' | 'kontakt';

export type LibraryTrack = {
  /** Único dentro da fonte (ex.: id do OpenSubsonic, id do item do Acervo, URI do arquivo local). */
  id: string;
  source: LibrarySourceId;
  title: string;
  artist?: string;
  album?: string;
  durationSecs?: number;
  bpm?: number;
  itemType?: LibraryCatalogItemType;
  packId?: string;
  packName?: string;
  tags?: string[];
  fileFormat?: string;
  contentHash?: string;
  /** Tamanho do arquivo em bytes, quando conhecido. */
  bytes?: number;
  /** Camelot (8A, 10B…). Ausente quando o Acervo não confia na análise (one-shots, ambiências). */
  key?: string;
  /** Nome do tom em pt-BR (`Lá menor`), mostrado junto do Camelot. */
  keyName?: string;
  /** Semente da paleta derivada da capa (mesma regra do Vitrola: coverArt/album/artist/title). */
  coverSeed: string;
  /** URL de capa (pode carregar credencial OpenSubsonic: só para `expo-image`, nunca para log). */
  coverUrl?: string;
  /** `file://` do arquivo local (fonte `device`). */
  localUri?: string;
  /** MIME do arquivo local, quando o sistema informou. */
  mimeType?: string;
  /** Gravação feita pelo próprio Sarau (botão Gravar), na fonte `device`. */
  recording?: boolean;
};

export type LibraryCollection = {
  id: string;
  title: string;
  subtitle?: string;
  coverSeed: string;
  coverUrl?: string;
  kind: 'album' | 'playlist' | 'artist' | 'pack' | 'crate';
  itemCount?: number;
  countsByType?: Partial<Record<LibraryCatalogItemType, number>>;
  /** Packs do Acervo: autor e licença para a linha de detalhes. */
  author?: string;
  license?: string;
  attribution?: string;
};

/** Como o Acervo entendeu a busca (`loop 120` → palavras `loop` + 115–125 BPM). */
export type InterpretedQuery = { text: string; bpmMin?: number; bpmMax?: number; strict: boolean };

export type LibraryTrackPage = {
  tracks: LibraryTrack[];
  nextCursor: string | null;
  /** Quantos itens de cada tipo casam com a busca e os filtros atuais (ignorando o tipo). */
  counts?: Partial<Record<LibraryCatalogItemType, number>>;
  interpreted?: InterpretedQuery;
};
