export type LibrarySourceId = 'demo' | 'vitrola' | 'acervo';
export type LibraryItemFilter = 'sample' | 'loop';
export type LibraryCatalogItemType = LibraryItemFilter | 'kit' | 'instrument' | 'preset' | 'ir' | 'midi' | 'kontakt';

export type LibraryTrack = {
  /** Único dentro da fonte (ex.: id do OpenSubsonic). */
  id: string;
  source: LibrarySourceId;
  title: string;
  artist?: string;
  album?: string;
  durationSecs?: number;
  bpm?: number;
  itemType?: LibraryItemFilter;
  packId?: string;
  tags?: string[];
  fileFormat?: string;
  contentHash?: string;
  /** Camelot (8A, 10B…). */
  key?: string;
  /** Semente da paleta derivada da capa (mesma regra do Vitrola: coverArt/album/artist/title). */
  coverSeed: string;
  /** URL de capa (pode carregar credencial OpenSubsonic: só para `expo-image`, nunca para log). */
  coverUrl?: string;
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
};

export type LibraryTrackPage = { tracks: LibraryTrack[]; nextCursor: string | null };
