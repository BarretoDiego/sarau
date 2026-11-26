import { MELODIC_VOICES, type RecordedNote } from './instrument-playback.ts';

const TICKS_PER_QUARTER = 480;
const MAX_TICK = 0x0fffffff;
const DRUM_CHANNEL = 9;
const MELODIC_PROGRAMS = [0, 24, 25, 27, 33, 48];
const DRUM_PITCHES = [36, 38, 42, 46, 45, 50, 39, 49];

type MidiNote = { channel: number; pitch: number; velocity: number; start: number; end: number };
type MidiEvent = { tick: number; release: boolean; bytes: number[] };

function appendDelta(track: number[], delta: number) {
  const bytes = [delta & 0x7f];
  for (delta >>= 7; delta > 0; delta >>= 7) bytes.unshift((delta & 0x7f) | 0x80);
  track.push(...bytes);
}

export function encodeInstrumentMidi(notes: readonly RecordedNote[], bpm = 120): Uint8Array {
  const tempoBpm = Number.isFinite(bpm) && bpm > 0 ? bpm : 120;
  const tempo = Math.min(0xffffff, Math.max(1, Math.round(60_000_000 / tempoBpm)));
  const ticks = (ms: number) => Math.round(ms * 1000 * TICKS_PER_QUARTER / tempo);
  const segments: MidiNote[] = [];
  for (const note of notes) {
    if (!Number.isFinite(note.offsetMs) || !Number.isFinite(note.durationMs) || !Number.isFinite(note.velocity)) continue;
    const channel = note.voice === 'drums' ? DRUM_CHANNEL : MELODIC_VOICES.indexOf(note.voice);
    const pitch = channel === DRUM_CHANNEL ? DRUM_PITCHES[note.note] : note.note;
    if (channel < 0 || pitch == null || !Number.isInteger(pitch) || pitch < 0 || pitch > 127) continue;
    const start = Math.min(MAX_TICK - 1, Math.max(0, ticks(note.offsetMs)));
    const end = Math.min(MAX_TICK, Math.max(start + 1, ticks(note.offsetMs + note.durationMs)));
    const velocity = Math.min(127, Math.max(1, Math.round(note.velocity * 127)));
    segments.push({ channel, pitch, velocity, start, end });
  }

  // A later note of the same pitch can otherwise be cut off by the first note's release.
  segments.sort((a, b) => a.start - b.start);
  const previous = new Map<number, MidiNote>();
  for (const segment of segments) {
    const key = segment.channel * 128 + segment.pitch;
    const last = previous.get(key);
    if (last) last.end = Math.min(last.end, segment.start);
    previous.set(key, segment);
  }

  const usedChannels = new Set<number>();
  const events: MidiEvent[] = [];
  for (const { channel, pitch, velocity, start, end } of segments) {
    if (start === end) continue;
    usedChannels.add(channel);
    events.push(
      { tick: start, release: false, bytes: [0x90 | channel, pitch, velocity] },
      { tick: end, release: true, bytes: [0x80 | channel, pitch, 0] },
    );
  }
  events.sort((a, b) => a.tick - b.tick || Number(b.release) - Number(a.release));

  const track = [0, 0xff, 0x51, 3, tempo >> 16, (tempo >> 8) & 0xff, tempo & 0xff];
  MELODIC_PROGRAMS.forEach((program, channel) => {
    if (usedChannels.has(channel)) track.push(0, 0xc0 | channel, program);
  });
  let previousTick = 0;
  for (const event of events) {
    appendDelta(track, event.tick - previousTick);
    track.push(...event.bytes);
    previousTick = event.tick;
  }
  track.push(0, 0xff, 0x2f, 0);

  const file = new Uint8Array(22 + track.length);
  file.set([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0x01, 0xe0]);
  file.set([0x4d, 0x54, 0x72, 0x6b], 14);
  new DataView(file.buffer).setUint32(18, track.length);
  file.set(track, 22);
  return file;
}
