/**
 * Tom em duas notações, iguais em chips, linhas e decks: nome em pt-BR e Camelot (`Lá menor · 8A`).
 * O Acervo manda o tom com sustenido (`A#`, `F#`); aqui ele vira o nome usual de cada modo
 * (Si♭ maior, Sol♯ menor).
 */
import { formatKey } from '../ui/format.ts';

export type Scale = 'major' | 'minor';
export const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

const MAJOR_NAMES = ['Dó', 'Ré♭', 'Ré', 'Mi♭', 'Mi', 'Fá', 'Fá♯', 'Sol', 'Lá♭', 'Lá', 'Si♭', 'Si'];
const MINOR_NAMES = ['Dó', 'Dó♯', 'Ré', 'Mi♭', 'Mi', 'Fá', 'Fá♯', 'Sol', 'Sol♯', 'Lá', 'Si♭', 'Si'];
const FLATS: Record<string, string> = { Db: 'C#', Eb: 'D#', Gb: 'F#', Ab: 'G#', Bb: 'A#', Cb: 'B', Fb: 'E' };
// Posição de cada tônica na roda Camelot (número - 1), a partir de 8B = Dó maior e 8A = Lá menor.
const CAMELOT_MAJOR = ['C', 'G', 'D', 'A', 'E', 'B', 'F#', 'C#', 'G#', 'D#', 'A#', 'F'];
const CAMELOT_MINOR = ['A', 'E', 'B', 'F#', 'C#', 'G#', 'D#', 'A#', 'F', 'C', 'G', 'D'];

const sharp = (tonic: string) => FLATS[tonic] ?? tonic;

/** `Lá menor`, `Si♭ maior`; vazio para tônica desconhecida. */
export function keyName(tonic: string | null | undefined, scale: string | null | undefined): string {
  if (!tonic) return '';
  const index = NOTES.indexOf(sharp(tonic) as (typeof NOTES)[number]);
  if (index < 0) return '';
  return scale === 'minor' ? `${MINOR_NAMES[index]} menor` : `${MAJOR_NAMES[index]} maior`;
}

/** Camelot a partir de tônica + modo (A minor → 8A). */
export function camelotOf(tonic: string | null | undefined, scale: string | null | undefined): string {
  if (!tonic) return '';
  const list = scale === 'minor' ? CAMELOT_MINOR : CAMELOT_MAJOR;
  const index = list.indexOf(sharp(tonic));
  if (index < 0) return '';
  return `${((index + 7) % 12) + 1}${scale === 'minor' ? 'A' : 'B'}`;
}

/** Tônica (com sustenido) e modo de um código Camelot (`8A` → A minor). */
export function parseCamelot(code: string | null | undefined): { tonic: string; scale: Scale } | null {
  const match = /^(1[0-2]|[1-9])([AB])$/i.exec(code?.trim() ?? '');
  if (!match) return null;
  const index = (Number(match[1]) + 4) % 12;
  const minor = match[2].toUpperCase() === 'A';
  return { tonic: (minor ? CAMELOT_MINOR : CAMELOT_MAJOR)[index], scale: minor ? 'minor' : 'major' };
}

/** Rótulo completo para o que vier: tônica/modo e/ou Camelot. */
export function keyLabel(input: { tonic?: string | null; scale?: string | null; camelot?: string | null }): string {
  const parsed = input.tonic ? { tonic: input.tonic, scale: input.scale ?? 'major' } : parseCamelot(input.camelot);
  const camelot = input.camelot || (parsed ? camelotOf(parsed.tonic, parsed.scale) : '');
  return formatKey(parsed ? keyName(parsed.tonic, parsed.scale) || undefined : undefined, camelot || undefined);
}
