import { isAccidental } from './melodic-theory.ts';

const MIN_KEY_WIDTH = 44;
const OCTAVE_WHITE_KEYS = 7;
export const KEYBED_RANGES = [
  { id: 'lower', label: 'Dó a Mi' },
  { id: 'upper', label: 'Fá a Si' },
] as const;

export type NarrowKeybedRange = typeof KEYBED_RANGES[number]['id'];
type KeybedRange = NarrowKeybedRange | 'all';

export function keybedRange(available: number, preferred: NarrowKeybedRange): KeybedRange {
  return available > 0 && available < OCTAVE_WHITE_KEYS * MIN_KEY_WIDTH ? preferred : 'all';
}

export function keybedGeometry(octaveNotes: readonly number[], available: number, range: KeybedRange) {
  const pitches = range === 'lower' ? octaveNotes.slice(0, 5) : range === 'upper' ? octaveNotes.slice(5) : octaveNotes;
  const whiteCount = range === 'lower' ? 3 : range === 'upper' ? 4 : OCTAVE_WHITE_KEYS;
  const whiteWidth = available / whiteCount;
  const blackWidth = Math.min(whiteWidth, Math.max(MIN_KEY_WIDTH, Math.min(whiteWidth * 0.84, 68)));
  let white = 0;
  const keys = pitches.map(pitch => {
    const black = isAccidental(pitch);
    return {
      pitch,
      black,
      left: black ? white * whiteWidth - blackWidth / 2 : white++ * whiteWidth,
      width: black ? blackWidth : whiteWidth,
    };
  });
  // Black keys need hit priority only over the upper portion of the white keys.
  return [...keys.filter(key => !key.black), ...keys.filter(key => key.black)];
}

/**
 * Barra das Teclas: as linhas dependem só da largura e da fonte, não do texto atual (tom e escala
 * reservam a largura do rótulo mais longo, "Pentatônica"). Assim trocar de escala não empurra
 * o botão Som para outra linha.
 * - `single`: tudo numa linha (paisagem larga);
 * - `double`: [Tom][Escala][Oitava][Sustain] / [Som][Execução][Notas|Acordes|Arpejo];
 * - `triple`: [Tom][Escala] / [Oitava][Sustain][Som][Execução] / [Notas|Acordes|Arpejo].
 */
export type KeysToolbarRows = 'single' | 'double' | 'triple';

const textButton = (chars: number, fontScale: number) => Math.max(44, 20 + chars * 7.2 * fontScale);

export function keysToolbarMetrics(fontScale: number) {
  const scale = Math.max(1, fontScale);
  const tone = textButton(9, scale); // "Tom · Mi♭"
  const scale_ = textButton(11, scale); // "Pentatônica"
  const octave = 100 + 13 * scale;
  const sustain = textButton(7, scale);
  const actions = 3 * (16 + 7 * 7.6 * scale) + 12; // "Acordes" em 13 pt
  return {
    tone, scale: scale_, octave, sustain, actions,
    rowA: tone + scale_ + octave + sustain + 18,
    rowB: 44 + 44 + 12 + actions,
  };
}

export function keysToolbarRows(available: number, fontScale: number): KeysToolbarRows {
  const m = keysToolbarMetrics(fontScale);
  if (available >= m.rowA + m.rowB + 6) return 'single';
  if (available >= m.rowA && available >= m.rowB) return 'double';
  return 'triple';
}

/** Altura do gabinete além das teclas (friso e borda inferior do `KeybedCase`). */
export const KEYBED_CHROME = 41;
const MIN_KEY_HEIGHT = 180;
const MAX_KEY_HEIGHT = 322;

/**
 * Em retrato, o espaço livre embaixo das teclas vira uma segunda oitava (como no GarageBand);
 * sem espaço para duas, uma oitava mais alta. `free` é a altura disponível para os teclados.
 */
export function portraitKeybeds(free: number): { rows: 1 | 2; keyHeight: number } {
  if (free >= 2 * (MIN_KEY_HEIGHT + KEYBED_CHROME) + 8) {
    return { rows: 2, keyHeight: Math.floor(Math.min(MAX_KEY_HEIGHT, (free - 8) / 2 - KEYBED_CHROME)) };
  }
  return { rows: 1, keyHeight: Math.floor(Math.min(MAX_KEY_HEIGHT, Math.max(MIN_KEY_HEIGHT, free - KEYBED_CHROME))) };
}
