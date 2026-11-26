import { hashSeed, seededRandom } from '../engine/demo-peaks.ts';
import type { LibraryCollection, LibraryTrack } from './types.ts';

/** Biblioteca de demonstração: faixas com nomes procedurais, BPM/tom plausíveis e capas geradas. */
const FIRST = ['Maré', 'Neon', 'Brisa', 'Quintal', 'Vidro', 'Aurora', 'Ladeira', 'Farol', 'Cobalto', 'Seresta', 'Garoa', 'Mangue', 'Poeira', 'Cais', 'Lua'];
const SECOND = ['Alta', 'de Março', 'Elétrica', 'do Norte', 'em Fita', 'Noturna', 'de Vinil', 'Dourada', 'Lenta', 'Sem Fim', 'do Sul', 'Azul', 'Quente', 'Rara'];
const ARTISTS = ['Coletivo Pé-de-Moleque', 'Duo Varanda', 'Ana Fita', 'Os Sintéticos', 'Baile da Estação', 'Rádio Caramujo', 'Tropicalha', 'Lia Modular'];
const CRATES = ['Aquecimento', 'Pico da noite', 'Sunset', 'Samples favoritos'];
const KEYS = ['1A', '2A', '3A', '4A', '5A', '6A', '7A', '8A', '9A', '10A', '11A', '12A', '1B', '4B', '8B', '10B', '11B'];

export function demoTracks(count = 36): LibraryTrack[] {
  const rand = seededRandom(hashSeed('sarau-demo-library'));
  const pick = <T,>(list: readonly T[]) => list[Math.floor(rand() * list.length)];
  return Array.from({ length: count }, (_, index) => {
    const title = `${pick(FIRST)} ${pick(SECOND)}`;
    const artist = pick(ARTISTS);
    const album = `${pick(FIRST)} ${pick(['EP', 'Vol. 1', 'Sessions', 'Ao Vivo', 'Remixes'])}`;
    return {
      id: `demo-${index + 1}`,
      source: 'demo',
      title,
      artist,
      album,
      durationSecs: Math.round(150 + rand() * 240),
      bpm: Math.round((96 + rand() * 34) * 10) / 10,
      key: pick(KEYS),
      coverSeed: `demo-cover-${index + 1}|${album}|${artist}`,
    } satisfies LibraryTrack;
  });
}

export function demoCrates(tracks = demoTracks()): (LibraryCollection & { trackIds: string[] })[] {
  return CRATES.map((title, index) => {
    const ids = tracks.filter((_, i) => i % CRATES.length === index).map(track => track.id);
    return { id: `crate-${index}`, title, subtitle: `${ids.length} faixas`, coverSeed: `crate-${title}`, kind: 'crate', trackIds: ids };
  });
}

export const DEMO_TRACKS = demoTracks();
