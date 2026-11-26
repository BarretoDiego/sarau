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
