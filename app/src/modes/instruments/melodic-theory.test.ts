import assert from 'node:assert/strict';
import test from 'node:test';
import { chordBank, chordLabel, keyboardChord, noteName, notesInOctave, rhythmInterval, stringVoicing } from './melodic-theory.ts';

test('a transposed keyboard scale stays in its selected octave and wraps pitch classes', () => {
  assert.deepEqual(notesInOctave(4, 2, 'major'), [61, 62, 64, 66, 67, 69, 71]);
  assert.deepEqual(notesInOctave(2, 9, 'minor'), [36, 38, 40, 41, 43, 45, 47]);
  assert.equal(noteName(83), 'Si5');
});

test('keyboard chords follow the selected scale and invert high notes into the sample range', () => {
  assert.deepEqual(keyboardChord(62, 0, 'major'), [62, 65, 69]);
  assert.deepEqual(keyboardChord(61, 0, 'major'), []);
  assert.deepEqual(keyboardChord(83, 0, 'major'), [74, 77, 83]);
});

test('the strings bank offers seven diatonic chords and a replaceable dominant', () => {
  const chords = chordBank(0, 'major');
  assert.deepEqual(chords.map(chord => chordLabel(chord)), ['Dó', 'Rém', 'Mim', 'Fá', 'Sol', 'Lám', 'Si°', 'Sol7']);
  const custom = { root: 6, quality: 'minor' } as const;
  assert.deepEqual(chordBank(0, 'major', custom).slice(0, 7), chords.slice(0, 7));
  assert.deepEqual(chordBank(0, 'major', custom).at(-1), custom);
  assert.equal(chordLabel(chordBank(9, 'minor').at(-1)!), 'Mi7');
  assert.equal(stringVoicing('bass', { root: 3, quality: 'minor' })[0], 39);
});

test('all supported string voicings stay in range with ascending chord tones', () => {
  const voices = ['nylon', 'steel', 'electric', 'bass', 'strings'] as const;
  for (let root = 0; root < 12; root++) {
    for (const mode of ['major', 'minor'] as const) {
      for (const chord of chordBank(root, mode)) {
        for (const voice of voices) {
          const notes = stringVoicing(voice, chord);
          assert.equal(notes.length, voice === 'bass' || voice === 'strings' ? 4 : 6);
          assert.ok(notes.every((note, index) => note >= 36 && note <= 83 && (index === 0 || note > notes[index - 1])));
        }
      }
    }
  }
});

test('arp divisions track transport BPM and recover from invalid timings', () => {
  assert.equal(rhythmInterval(120), 125);
  assert.equal(rhythmInterval(90, 2), 60_000 / 90 / 2);
  assert.equal(rhythmInterval(Number.NaN), 125);
});

test('chord keys are named after the chord they play (#15)', async () => {
  const { chordFromNotes } = await import('./melodic-theory.ts');
  const name = (notes: number[]) => {
    const chord = chordFromNotes(notes);
    return chord ? [chordLabel(chord), chordLabel(chord, true)] : null;
  };
  // Dó maior: Lá vira Lá menor; Si, Si diminuto.
  assert.deepEqual(name(keyboardChord(69, 0, 'major')), ['Lám', 'Lá menor']);
  assert.deepEqual(name(keyboardChord(65, 0, 'major')), ['Fá', 'Fá maior']);
  assert.deepEqual(name(keyboardChord(71, 0, 'major')), ['Si°', 'Si diminuto']);
  // Uma inversão (Dó-Mi-Lá) é reconhecida pelo acorde, não pelo baixo.
  assert.deepEqual(name(keyboardChord(60, 0, 'pentatonic')), ['Lám', 'Lá menor']);
  // Notas fora de qualquer tríade conhecida ficam sem nome de acorde.
  assert.equal(chordFromNotes([60, 61, 62]), null);
  assert.equal(chordFromNotes([60]), null);
  // Toda tecla de uma escala diatônica tem nome.
  for (const scale of ['major', 'minor', 'chromatic'] as const) {
    for (const pitch of notesInOctave(4, 9, scale)) assert.ok(chordFromNotes(keyboardChord(pitch, 9, scale)), `${scale} ${pitch}`);
  }
});
