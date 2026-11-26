export const TONES = ['Dó', 'Dó♯', 'Ré', 'Mi♭', 'Mi', 'Fá', 'Fá♯', 'Sol', 'Lá♭', 'Lá', 'Si♭', 'Si'] as const;
const BLACK = new Set([1, 3, 6, 8, 10]);
const MIN_NOTE = 36;
const MAX_NOTE = 83;

export const SCALE_INTERVALS = {
  chromatic: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  major: [0, 2, 4, 5, 7, 9, 11],
  minor: [0, 2, 3, 5, 7, 8, 10],
  pentatonic: [0, 2, 4, 7, 9],
} as const;

export type Scale = keyof typeof SCALE_INTERVALS;
export type KeyMode = 'major' | 'minor';
export type ChordQuality = 'major' | 'minor' | 'diminished' | 'dominant7';
export type Chord = { root: number; quality: ChordQuality };
export type StringVoice = 'nylon' | 'steel' | 'electric' | 'bass' | 'strings';

const CHORD_INTERVALS: Record<ChordQuality, readonly number[]> = {
  major: [0, 4, 7],
  minor: [0, 3, 7],
  diminished: [0, 3, 6],
  dominant7: [0, 4, 7, 10],
};
const CHORD_SUFFIX: Record<ChordQuality, string> = { major: '', minor: 'm', diminished: '°', dominant7: '7' };
const CHORD_DESCRIPTION: Record<ChordQuality, string> = { major: 'maior', minor: 'menor', diminished: 'diminuto', dominant7: 'com sétima dominante' };
const GUITAR_TUNING = [40, 45, 50, 55, 59, 64];
const BASS_TUNING = [40, 45, 50, 55]; // The kit's range starts at C2, so bass uses octave-up tuning.
const BOWED_TUNING = [55, 62, 69, 76];

function pitchClass(note: number) {
  return ((note % 12) + 12) % 12;
}

export function noteName(note: number, withOctave = true) {
  const name = TONES[pitchClass(note)];
  return withOctave ? `${name}${Math.floor(note / 12) - 1}` : name;
}

export function isAccidental(note: number) {
  return BLACK.has(pitchClass(note));
}

export function notesInOctave(octave: number, root: number, scale: Scale) {
  const first = (octave + 1) * 12;
  const intervals: readonly number[] = SCALE_INTERVALS[scale];
  return intervals
    .map(interval => first + pitchClass(root + interval))
    .sort((a, b) => a - b);
}

export function keyboardChord(note: number, root: number, scale: Scale) {
  let intervals: number[] = [0, 4, 7];
  if (scale !== 'chromatic') {
    const scaleNotes: readonly number[] = SCALE_INTERVALS[scale];
    const degree = scaleNotes.indexOf(pitchClass(note - root));
    if (degree < 0) return [];
    intervals = [0, 2, 4].map(step => {
      const index = degree + step;
      return scaleNotes[index % scaleNotes.length] + 12 * Math.floor(index / scaleNotes.length) - scaleNotes[degree];
    });
  }
  // Invert high chords around the top of the keyboard kit without changing their notes.
  return intervals.map(interval => {
    const pitch = note + interval;
    return pitch > MAX_NOTE ? pitch - 12 : pitch;
  }).sort((a, b) => a - b);
}

export function chordBank(root: number, keyMode: KeyMode, custom?: Chord): Chord[] {
  const qualities: readonly ChordQuality[] = keyMode === 'major'
    ? ['major', 'minor', 'minor', 'major', 'major', 'minor', 'diminished']
    : ['minor', 'diminished', 'major', 'minor', 'minor', 'major', 'major'];
  return [
    ...SCALE_INTERVALS[keyMode].map((interval, degree) => ({
      root: pitchClass(root + interval), quality: qualities[degree],
    })),
    custom ?? { root: pitchClass(root + 7), quality: 'dominant7' },
  ];
}

export function chordLabel(chord: Chord, spoken = false) {
  return spoken
    ? `${noteName(chord.root, false)} ${CHORD_DESCRIPTION[chord.quality]}`
    : `${noteName(chord.root, false)}${CHORD_SUFFIX[chord.quality]}`;
}

export function stringVoicing(voice: StringVoice, chord: Chord) {
  const tuning = voice === 'bass' ? BASS_TUNING : voice === 'strings' ? BOWED_TUNING : GUITAR_TUNING;
  const pitches = CHORD_INTERVALS[chord.quality].map(interval => pitchClass(chord.root + interval));
  let previous = MIN_NOTE - 1;
  return tuning.map((open, index) => {
    if (voice === 'bass' && index === 0) {
      previous = MIN_NOTE + pitchClass(chord.root);
      return previous;
    }
    // Select the nearest higher chord tone that keeps the voicing ascending and playable.
    for (let note = Math.max(open, previous + 1); note <= MAX_NOTE; note++) {
      if (pitches.includes(pitchClass(note))) {
        previous = note;
        return note;
      }
    }
    return previous;
  });
}

export function rhythmInterval(bpm: number, division = 4) {
  return 60_000 / (Number.isFinite(bpm) && bpm > 0 ? bpm : 120) / division;
}
