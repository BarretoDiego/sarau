import type { EngineEvent } from '../../../modules/sarau-engine/src/commands';
import { DRUM_BANK, DRUM_PATTERN_SLOT } from './drum-pattern.ts';
import { instrumentPad, type RecordedNote } from './instrument-playback.ts';

type PatternEvent = Extract<EngineEvent, { type: 'patternEvent' }>;
type DrumWindow = { from: number; until: number };

export class DrumTakeEvents {
  private readonly windows = new Map<string, DrumWindow>();
  private readonly hits: { frame: number; window: DrumWindow; note: RecordedNote }[] = [];
  private readonly startFrame: number;
  private readonly sampleRate: number;

  constructor(startFrame: number, sampleRate: number) {
    this.startFrame = startFrame;
    this.sampleRate = sampleRate;
  }

  start(run: string, frame: number): void {
    this.windows.set(run, { from: Math.max(frame, this.startFrame), until: Infinity });
  }

  stop(run: string, frame: number): void {
    const window = this.windows.get(run);
    if (window) window.until = Math.min(window.until, frame);
  }

  add(event: PatternEvent): void {
    if (event.slot !== DRUM_PATTERN_SLOT || event.value.out !== 'pads' || event.value.outId !== DRUM_BANK) return;
    // Start and cycle updates stamp the root id. The engine reports it last.
    const window = this.windows.get(event.nodeIds.at(-1) ?? '');
    if (!window || event.frame < window.from || event.frame >= window.until) return;
    const note = Number(event.value.value ?? event.value.s);
    const velocity = Number(event.value.gain ?? 1);
    if (instrumentPad('drums', note) === null || !Number.isFinite(velocity)) return;
    const offsetMs = (event.frame - this.startFrame) * 1000 / this.sampleRate;
    this.hits.push({ frame: event.frame, window, note: { voice: 'drums', note, offsetMs, velocity, durationMs: 120 } });
  }

  notes(endFrame: number): RecordedNote[] {
    // An update can arrive in JS before its audio frame. Recheck the window
    // at finalization in case a subsequent stop cancelled the sound.
    return this.hits.flatMap(hit => hit.frame < Math.min(endFrame, hit.window.until) ? [hit.note] : []);
  }
}
