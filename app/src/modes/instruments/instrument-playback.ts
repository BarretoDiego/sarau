export const MELODIC_VOICES = ['piano', 'nylon', 'steel', 'electric', 'bass', 'strings'] as const;
const FIRST_MELODIC_PAD = 144;
export type InstrumentVoice = typeof MELODIC_VOICES[number] | 'drums';

export type InstrumentNote = {
  voice: InstrumentVoice;
  note: number;
  velocity?: number;
  offsetMs?: number;
  durationMs?: number;
};

export type InstrumentPlayback = {
  enabled: boolean;
  noteOn(voice: InstrumentVoice, note: number, velocity?: number): boolean;
  noteOff(voice: InstrumentVoice, note: number): void;
  playNotes(notes: readonly InstrumentNote[]): boolean;
  startDrumRun(schedule: (run: string) => boolean): string | null;
  endDrumRun(run: string): void;
  stop(): void;
};

export type RecordedNote = Required<InstrumentNote>;
export type InstrumentTake = { id: number; createdAt: number; bpm: number; notes: RecordedNote[] };
export type InstrumentHit = { pad: number; velocity: number | null; offsetMs: number };
type ScheduledHit = InstrumentHit & { frame: number; submitted: boolean };

export function instrumentPad(voice: InstrumentVoice, note: number): number | null {
  if (!Number.isInteger(note)) return null;
  if (voice === 'drums') return note >= 0 && note < 8 ? 128 + note : null;
  const family = MELODIC_VOICES.indexOf(voice);
  return family >= 0 && note >= 36 && note <= 83 ? FIRST_MELODIC_PAD + family * 48 + note - 36 : null;
}

export function instrumentHits(notes: readonly InstrumentNote[]): InstrumentHit[] {
  const events: InstrumentHit[] = [];
  for (const { voice, note, velocity = 0.8, offsetMs = 0, durationMs = 180 } of notes) {
    const pad = instrumentPad(voice, note);
    if (pad === null || !Number.isFinite(offsetMs) || !Number.isFinite(durationMs) || !Number.isFinite(velocity)) continue;
    const onset = Math.max(0, offsetMs);
    events.push({ pad, velocity: Math.max(0, Math.min(1, velocity)), offsetMs: onset });
    if (voice !== 'drums') events.push({ pad, velocity: null, offsetMs: onset + Math.max(15, durationMs) });
  }
  return events.sort((a, b) => a.offsetMs - b.offsetMs || Number(a.velocity !== null) - Number(b.velocity !== null));
}

export class InstrumentCueQueue {
  private events: ScheduledHit[] = [];
  private sounding = new Map<number, number>();

  get pending(): boolean { return this.events.length > 0; }

  isSounding(pad: number): boolean { return this.sounding.has(pad); }

  enqueue(hits: readonly InstrumentHit[], startFrame: number, sampleRate: number): number {
    const framed = hits.map(hit => ({
      ...hit,
      frame: startFrame + Math.round(hit.offsetMs * sampleRate / 1000),
      submitted: false,
    }));
    this.events.push(...framed);
    this.events.sort((a, b) => a.frame - b.frame || Number(a.velocity !== null) - Number(b.velocity !== null));
    return framed[framed.length - 1].frame;
  }

  flush(frame: number, horizon: number, heldPads: ReadonlyMap<number, number>,
    send: (pad: number, velocity: number | null, frame: number) => boolean): boolean {
    const waiting: ScheduledHit[] = [];
    const releasing = new Set<number>();
    for (const event of this.events) {
      const { pad, velocity } = event;
      if (event.frame > frame) {
        waiting.push(event);
        // A PadOff releases every voice on this pad. Keep future releases local so a
        // newly queued or held note can extend that gate. A subsequent attack on the
        // same pad waits for the release, by up to one playback pulse.
        if (velocity === null) releasing.add(pad);
        else if (event.frame <= horizon && !event.submitted && !releasing.has(pad)) {
          if (!send(pad, velocity, event.frame)) return false;
          event.submitted = true;
        }
        continue;
      }

      const count = this.sounding.get(pad) ?? 0;
      if (velocity === null) {
        if (count > 1) this.sounding.set(pad, count - 1);
        else {
          this.sounding.delete(pad);
          if (count && !heldPads.has(pad) && !send(pad, null, frame)) return false;
        }
      } else {
        if (!event.submitted && !send(pad, velocity, frame)) return false;
        if (pad >= FIRST_MELODIC_PAD) this.sounding.set(pad, count + 1);
      }
    }
    this.events = waiting;
    return true;
  }

  clear(): void {
    this.events = [];
    this.sounding.clear();
  }
}

export type InstrumentReplay = { earliestEndFrame: number; timeoutAt: number };

export function instrumentReplayStatus(replay: InstrumentReplay, snapshot: { frame: number; activeVoices: number }, pending: boolean, now: number) {
  if (!pending && snapshot.frame >= replay.earliestEndFrame && snapshot.activeVoices === 0) return 'complete';
  return now >= replay.timeoutAt ? 'stalled' : 'playing';
}

export function finishTake(notes: readonly RecordedNote[], endMs: number): RecordedNote[] {
  return notes
    .filter(note => note.offsetMs < endMs)
    .map(note => ({ ...note, durationMs: Math.max(15, Math.min(note.durationMs, endMs - note.offsetMs)) }))
    .sort((a, b) => a.offsetMs - b.offsetMs);
}
