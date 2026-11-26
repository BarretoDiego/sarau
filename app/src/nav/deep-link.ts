import type { LibraryTrack } from '../library/types';
import type { Intent } from './router';

/**
 * Links `sarau://` aceitos pelo app.
 *
 * - `sarau://dj/load?song=<vitrolaSongId>[&deck=a|b]`   ("Mixar no Sarau", chamado pelo Vitrola)
 * - `sarau://pads/sample?song=<vitrolaSongId>[&bank=A..H][&pad=1..16]` ("Samplear no Sarau")
 * - `sarau://pair?v=2&name=…&pair=…&url=…[&fp=…]`          (QR do servidor Sarau / Pairing v2)
 * - `sarau://dj`, `sarau://pads`, `sarau://estudio`, `sarau://codigo`, `sarau://instrumentos`, `sarau://ajustes`, `sarau://parear`
 *
 * Tudo que não se encaixa devolve `null` (o app abre na tela inicial sem erro).
 */
export type DeepLink =
  | { kind: 'open'; screen: 'home' | 'dj' | 'pads' | 'studio' | 'code' | 'instruments' | 'settings' | 'pairing' }
  | { kind: 'dj-load'; songId: string; deck: 0 | 1 | null }
  | { kind: 'pads-sample'; songId: string; bank: number | null; pad: number | null }
  | { kind: 'pair'; uri: string };

type TrackDeepLink = Extract<DeepLink, { kind: 'dj-load' | 'pads-sample' }>;
type TrackDeepLinkResolution =
  | Extract<Intent, { kind: 'dj-load' | 'pads-sample' }>
  | { kind: 'connect-vitrola' }
  | { kind: 'track-unavailable'; screen: 'dj' | 'pads' };

export async function resolveTrackDeepLink(
  link: TrackDeepLink,
  hasVitrola: boolean,
  findTrack: (id: string) => Promise<LibraryTrack | null>,
  isCurrent: () => boolean,
): Promise<TrackDeepLinkResolution | null> {
  if (!hasVitrola) return { kind: 'connect-vitrola' };

  let track: LibraryTrack | null = null;
  try {
    track = await findTrack(link.songId);
  } catch {
    // Connection details may contain credentials. Present the same recovery as a missing song.
  }
  if (!isCurrent()) return null;
  if (!track) return { kind: 'track-unavailable', screen: link.kind === 'dj-load' ? 'dj' : 'pads' };

  return link.kind === 'dj-load'
    ? { kind: 'dj-load', track, deck: link.deck }
    : { kind: 'pads-sample', track, bank: link.bank, pad: link.pad };
}

/** IDs do Navidrome/OpenSubsonic são opacos; aceitamos um conjunto seguro de caracteres. */
const SONG_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

const SCREENS: Record<string, Exclude<DeepLink, { kind: 'dj-load' | 'pads-sample' | 'pair' }>['screen']> = {
  '': 'home', inicio: 'home', home: 'home', dj: 'dj', pads: 'pads', estudio: 'studio', studio: 'studio',
  codigo: 'code', code: 'code', instrumentos: 'instruments', instruments: 'instruments',
  ajustes: 'settings', settings: 'settings', parear: 'pairing',
};

export function parseDeepLink(raw: string | null | undefined): DeepLink | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'sarau:' || url.username || url.password) return null;
  // `sarau://dj/load` → host "dj", pathname "/load". Alguns sistemas entregam `sarau:///dj/load`.
  const parts = [url.hostname, ...url.pathname.split('/')].map(part => decodeURIComponent(part).toLowerCase()).filter(Boolean);
  const [head = '', action = ''] = parts;
  const params = url.searchParams;

  if (head === 'pair' && !action) return { kind: 'pair', uri: raw.trim() };

  if (head === 'dj' && action === 'load') {
    const songId = params.get('song') ?? '';
    if (!SONG_ID_RE.test(songId)) return null;
    const deckParam = (params.get('deck') ?? '').toLowerCase();
    const deck = deckParam === 'a' || deckParam === '1' ? 0 : deckParam === 'b' || deckParam === '2' ? 1 : null;
    return { kind: 'dj-load', songId, deck };
  }

  if (head === 'pads' && action === 'sample') {
    const songId = params.get('song') ?? '';
    if (!SONG_ID_RE.test(songId)) return null;
    const bankParam = (params.get('bank') ?? '').toUpperCase();
    const bankIndex = bankParam.length === 1 ? 'ABCDEFGH'.indexOf(bankParam) : -1;
    const padNumber = Number(params.get('pad'));
    const pad = Number.isInteger(padNumber) && padNumber >= 1 && padNumber <= 16 ? padNumber - 1 : null;
    return { kind: 'pads-sample', songId, bank: bankIndex >= 0 ? bankIndex : null, pad };
  }

  if (!action && head in SCREENS) return { kind: 'open', screen: SCREENS[head] };
  return null;
}

/** Monta o link que o Vitrola usa no botão "Mixar no Sarau". */
export function buildDjLoadLink(songId: string, deck?: 'a' | 'b'): string {
  const params = new URLSearchParams({ song: songId });
  if (deck) params.set('deck', deck);
  return `sarau://dj/load?${params.toString()}`;
}
