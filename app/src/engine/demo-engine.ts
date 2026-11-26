import { generateDemoPeaks, peakAt } from './demo-peaks.ts';
import { beatsToSecs, clamp, crossfaderGains, faderGain, planSync } from './mixer-math.ts';
import type {
  BandPeaks, CrossfaderCurve, CueRouting, DeckIndex, DeckSnapshot, EngineListener, EngineSnapshot, HotCueIndex,
  AppEngine, InstrumentVoiceId, InstrumentZone, LoopState, NoteRepeatDivision, PadBank, PadIndex, PreviewOptions,
  PreviewState, RecordingEnded, RecordingResult, RecordingState, SampleRegion, TrackSource, VoiceTweak,
} from './types.ts';
import { previewKey, recordingFileName } from './types.ts';

/**
 * Simulação do motor em TypeScript puro. Não toca áudio: avança posições com um relógio,
 * gera VU e picos falsos e mantém o mesmo estado que o motor Rust vai reportar.
 * Usada no `DEMO_MODE`, no web e enquanto o módulo nativo não existe.
 */

type DeckState = {
  source: TrackSource | null;
  title: string;
  artist?: string;
  coverSeed?: string;
  coverUrl?: string;
  positionSecs: number;
  durationSecs: number;
  playing: boolean;
  bpm: number;
  key: string;
  tempoRatio: number;
  keylock: boolean;
  loop: LoopState;
  hotCues: (number | null)[];
  cuePoint: number;
  trimDb: number;
  eq: [number, number, number];
  filter: number;
  fader: number;
  pfl: boolean;
  scratching: boolean;
  jogNudge: number;
  peaks?: BandPeaks;
  /** Deck seguido pelo SYNC (null = livre). */
  syncedTo: number | null;
  syncFold: number;
  syncRange?: number;
  ended: boolean;
};

type PadVoice = { level: number; repeat: { division: NoteRepeatDivision; swing: number; nextAt: number; velocity: number } | null; held: boolean };

const DIVISION_BEATS: Record<NoteRepeatDivision, number> = {
  '1/4': 1, '1/8': 0.5, '1/8T': 1 / 3, '1/16': 0.25, '1/16T': 1 / 6, '1/32': 0.125, '1/32T': 1 / 12,
};

function emptyDeck(): DeckState {
  return {
    source: null, title: '', positionSecs: 0, durationSecs: 0, playing: false, bpm: 0, key: '',
    tempoRatio: 1, keylock: true, loop: null, hotCues: Array(8).fill(null), cuePoint: 0,
    trimDb: 0, eq: [1, 1, 1], filter: 0, fader: 1, pfl: false, scratching: false, jogNudge: 0,
    syncedTo: null, syncFold: 1, ended: false,
  };
}

export type DemoEngineOptions = {
  /** Intervalo do relógio interno em ms (0 desliga o timer; os testes chamam `tick`). */
  intervalMs?: number;
  now?: () => number;
  /** Atraso simulado da decodificação de um instrumento (ms; 0 = no próximo microtask). */
  instrumentLoadMs?: number;
};

type DemoPreview = { key: string; startedAt: number; endsAt: number };

export class DemoEngine implements AppEngine {
  readonly kind = 'demo' as const;
  private decks: DeckState[] = [emptyDeck(), emptyDeck(), emptyDeck(), emptyDeck()];
  private crossfader = 0;
  private curve: CrossfaderCurve = 'smooth';
  private cueMix = 0.5;
  private cueVolume = 0.8;
  private masterVolume = 0.9;
  private cueRouting: CueRouting = 'masterOnly';
  private bpm = 120;
  private pads = new Map<string, PadVoice>();
  private padSources = new Map<string, { source: TrackSource; region: SampleRegion | null }>();
  private listeners = new Set<EngineListener>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastTick = 0;
  private clockSecs = 0;
  private snapshot: EngineSnapshot;
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly instrumentLoadMs: number;
  private instrumentVoices = new Map<InstrumentVoiceId, InstrumentZone[]>();
  private voiceTweaks = new Map<InstrumentVoiceId, VoiceTweak>();
  private preview: DemoPreview | null = null;
  private previewState: PreviewState = null;
  private previewListeners = new Set<(state: PreviewState) => void>();
  private recording: (NonNullable<RecordingState> & { clockStart: number }) | null = null;
  private recordingListeners = new Set<(state: RecordingState) => void>();
  private recordingEndedListeners = new Set<(ended: RecordingEnded) => void>();

  constructor(options: DemoEngineOptions = {}) {
    this.intervalMs = options.intervalMs ?? 16;
    this.now = options.now ?? (() => Date.now());
    this.instrumentLoadMs = options.instrumentLoadMs ?? 220;
    this.snapshot = this.buildSnapshot();
  }

  // ---------- decks ----------
  loadTrack(deck: DeckIndex, source: TrackSource): void {
    const d = this.decks[deck];
    const meta = source.meta;
    const duration = meta.durationSecs && meta.durationSecs > 0 ? meta.durationSecs : 240;
    const bpm = meta.bpm && meta.bpm > 0 ? meta.bpm : 120;
    const seed = source.kind === 'url' ? source.cacheKey : source.kind === 'demo' ? source.id : source.path;
    Object.assign(d, emptyDeck(), {
      source, title: meta.title, artist: meta.artist, coverSeed: meta.coverSeed ?? seed, coverUrl: meta.coverUrl,
      durationSecs: duration, bpm, key: meta.key ?? '', trimDb: d.trimDb, eq: d.eq, filter: d.filter, fader: d.fader, pfl: d.pfl,
      peaks: generateDemoPeaks(seed, duration, bpm),
    });
    this.emit();
  }

  play(deck: DeckIndex): void {
    this.ifLoaded(deck, d => {
      // Como o motor: depois do fim, PLAY recomeça do início.
      if (d.ended) d.positionSecs = 0;
      d.ended = false;
      d.playing = true;
    });
  }
  pause(deck: DeckIndex): void { this.ifLoaded(deck, d => { d.playing = false; }); }

  cue(deck: DeckIndex): void {
    this.ifLoaded(deck, d => {
      if (d.playing) { d.playing = false; d.positionSecs = d.cuePoint; } else { d.cuePoint = d.positionSecs; }
    });
  }

  seek(deck: DeckIndex, secs: number): void {
    this.ifLoaded(deck, d => { d.positionSecs = clamp(secs, 0, d.durationSecs); d.ended = false; });
  }

  setTempo(deck: DeckIndex, ratio: number): void {
    this.ifLoaded(deck, d => { d.tempoRatio = clamp(ratio, 0.5, 1.5); d.syncedTo = null; });
  }

  setKeylock(deck: DeckIndex, on: boolean): void { this.ifLoaded(deck, d => { d.keylock = on; }); }

  jog(deck: DeckIndex, velocity: number): void {
    this.ifLoaded(deck, d => { d.jogNudge = clamp(velocity, -1, 1) * 0.25; });
  }

  scratchStart(deck: DeckIndex): void { this.ifLoaded(deck, d => { d.scratching = true; }); }
  scratchMove(deck: DeckIndex, deltaSecs: number): void {
    this.ifLoaded(deck, d => { if (d.scratching) d.positionSecs = clamp(d.positionSecs + deltaSecs, 0, d.durationSecs); });
  }
  scratchEnd(deck: DeckIndex): void { this.ifLoaded(deck, d => { d.scratching = false; }); }

  setHotCue(deck: DeckIndex, index: HotCueIndex): void { this.ifLoaded(deck, d => { d.hotCues[index] = d.positionSecs; }); }
  jumpHotCue(deck: DeckIndex, index: HotCueIndex): void {
    this.ifLoaded(deck, d => {
      const at = d.hotCues[index];
      if (at === null || at === undefined) { d.hotCues[index] = d.positionSecs; return; }
      d.positionSecs = at;
      d.playing = true;
    });
  }
  clearHotCue(deck: DeckIndex, index: HotCueIndex): void { this.ifLoaded(deck, d => { d.hotCues[index] = null; }); }

  loopBeats(deck: DeckIndex, beats: number): void {
    this.ifLoaded(deck, d => {
      if (!(beats > 0)) return;
      const start = d.loop?.active ? d.loop.startSecs : d.positionSecs;
      const end = Math.min(d.durationSecs, start + beatsToSecs(beats, d.bpm));
      d.loop = { active: true, startSecs: start, endSecs: end, beats };
      if (d.positionSecs > end) d.positionSecs = start;
    });
  }

  loopExit(deck: DeckIndex): void { this.ifLoaded(deck, d => { d.loop = d.loop ? { ...d.loop, active: false } : null; }); }

  beatJump(deck: DeckIndex, beats: number): void {
    this.ifLoaded(deck, d => {
      const delta = beatsToSecs(beats, d.bpm);
      d.positionSecs = clamp(d.positionSecs + delta, 0, d.durationSecs);
      if (d.loop?.active) d.loop = { ...d.loop, startSecs: d.loop.startSecs + delta, endSecs: d.loop.endSecs + delta };
    });
  }

  sync(deck: DeckIndex, maxRange?: number): void {
    this.ifLoaded(deck, d => {
      const pick = (playing: boolean) => this.decks.findIndex((other, i) => i !== deck && other.source && (!playing || other.playing));
      const leader = pick(true) >= 0 ? pick(true) : pick(false);
      const master = this.decks[leader];
      if (!master) return;
      const raw = (master.bpm * master.tempoRatio) / d.bpm;
      const plan = planSync(d.bpm, master.bpm * master.tempoRatio, maxRange);
      if (!plan.ok) return;
      d.tempoRatio = plan.ratio;
      d.syncedTo = leader;
      d.syncFold = plan.ratio / raw;
      d.syncRange = maxRange;
    });
  }

  // ---------- mixer ----------
  setTrim(deck: DeckIndex, db: number): void { this.decks[deck].trimDb = clamp(db, -12, 12); this.emit(); }
  setEq(deck: DeckIndex, low: number, mid: number, high: number): void {
    this.decks[deck].eq = [clamp(low, 0, 2), clamp(mid, 0, 2), clamp(high, 0, 2)];
    this.emit();
  }
  setFilter(deck: DeckIndex, value: number): void { this.decks[deck].filter = clamp(value, -1, 1); this.emit(); }
  setFader(deck: DeckIndex, value: number): void { this.decks[deck].fader = clamp(value, 0, 1); this.emit(); }
  setPfl(deck: DeckIndex, on: boolean): void { this.decks[deck].pfl = on; this.emit(); }
  setCrossfader(value: number): void { this.crossfader = clamp(value, -1, 1); this.emit(); }
  setCrossfaderCurve(curve: CrossfaderCurve): void { this.curve = curve; this.emit(); }
  setCueMix(value: number): void { this.cueMix = clamp(value, 0, 1); }
  setCueVolume(value: number): void { this.cueVolume = clamp(value, 0, 1); }
  setMasterVolume(value: number): void { this.masterVolume = clamp(value, 0, 1); }
  async setCueRouting(routing: CueRouting) {
    this.cueRouting = routing;
    return { applied: true, routing };
  }

  /** Estado do mixer que não cabe no snapshot (para testes e para a tela de ajustes). */
  getMixerState() {
    return { curve: this.curve, cueMix: this.cueMix, cueVolume: this.cueVolume, masterVolume: this.masterVolume, cueRouting: this.cueRouting, bpm: this.bpm };
  }

  // ---------- pads ----------
  loadPad(bank: PadBank, pad: PadIndex, source: TrackSource, region: SampleRegion | null, onComplete?: (loaded: boolean) => void): void {
    this.padSources.set(`${bank}:${pad}`, { source, region });
    onComplete?.(true);
  }

  triggerPad(bank: PadBank, pad: PadIndex, velocity: number): void {
    const voice = this.voice(bank, pad);
    voice.level = clamp(velocity, 1, 127) / 127;
    voice.held = true;
    if (voice.repeat) {
      voice.repeat.velocity = velocity;
      voice.repeat.nextAt = this.clockSecs + this.repeatInterval(voice.repeat.division);
    }
    this.emit();
  }

  releasePad(bank: PadBank, pad: PadIndex): void { this.voice(bank, pad).held = false; }

  setNoteRepeat(bank: PadBank, pad: PadIndex, division: NoteRepeatDivision | null, swing: number): void {
    const voice = this.voice(bank, pad);
    voice.repeat = division ? { division, swing: clamp(swing, 0.5, 0.75), nextAt: this.clockSecs, velocity: 100 } : null;
  }

  setBpm(bpm: number): void { this.bpm = clamp(bpm, 30, 300); }

  /** Quantos disparos o note repeat gerou (só para testes/diagnóstico). */
  repeatCount = 0;

  // ---------- instrumentos do Acervo ----------
  loadInstrumentZones(voice: InstrumentVoiceId, zones: readonly InstrumentZone[]): Promise<{ zones: number }> {
    const playable = zones.filter(zone => zone.path && zone.lokey <= zone.hikey);
    if (!playable.length) return Promise.reject(new Error('O instrumento não tem zonas tocáveis.'));
    return new Promise(resolve => {
      const finish = () => {
        this.instrumentVoices.set(voice, playable.map(zone => ({ ...zone })));
        resolve({ zones: playable.length });
      };
      if (this.instrumentLoadMs > 0) setTimeout(finish, this.instrumentLoadMs);
      else queueMicrotask(finish);
    });
  }

  resetInstrumentVoice(voice: InstrumentVoiceId): void {
    this.instrumentVoices.delete(voice);
    this.voiceTweaks.delete(voice);
  }

  setInstrumentVoiceParams(voice: InstrumentVoiceId, tweak: VoiceTweak): void { this.voiceTweaks.set(voice, tweak); }

  /** Último ajuste por voz (testes). */
  getVoiceTweak(voice: InstrumentVoiceId): VoiceTweak | null { return this.voiceTweaks.get(voice) ?? null; }

  /** Zonas instaladas por voz (vazio = sintetizado). Só para testes e diagnóstico. */
  getInstrumentVoice(voice: InstrumentVoiceId): readonly InstrumentZone[] | null {
    return this.instrumentVoices.get(voice) ?? null;
  }

  // ---------- prévia da biblioteca ----------
  previewPlay(source: TrackSource, options: PreviewOptions = {}): void {
    const start = Math.max(0, options.startSecs ?? 0);
    const max = options.maxSecs && options.maxSecs > 0 ? options.maxSecs : 12;
    const duration = source.meta.durationSecs && source.meta.durationSecs > 0 ? source.meta.durationSecs : max + start;
    const length = Math.max(0.05, Math.min(max, duration - start));
    this.preview = { key: previewKey(source), startedAt: this.clockSecs, endsAt: this.clockSecs + length };
    this.setPreview({ key: this.preview.key, loading: false });
    this.ensureTimer();
    this.emit();
  }

  previewStop(): void {
    if (!this.preview) return;
    this.preview = null;
    this.setPreview(null);
    this.emit();
  }

  subscribePreview(listener: (state: PreviewState) => void): () => void {
    this.previewListeners.add(listener);
    return () => { this.previewListeners.delete(listener); };
  }

  getPreview(): PreviewState { return this.previewState; }

  // ---------- gravação do master (simulada: não grava nada) ----------
  startRecording(label = 'master'): Promise<{ path: string }> {
    if (this.recording) return Promise.reject(new Error('Já existe uma gravação em curso.'));
    const path = `demo://recordings/${recordingFileName(label, new Date(this.now()))}`;
    this.recording = { startedAt: this.now(), path, label, clockStart: this.clockSecs };
    this.notifyRecording();
    return Promise.resolve({ path });
  }

  stopRecording(path?: string): Promise<RecordingResult> {
    const current = this.recording;
    if (!current) return Promise.reject(new Error('Nenhuma gravação em curso.'));
    if (path !== undefined && current.path !== path) return Promise.reject(new Error('A gravação em curso é outra.'));
    this.recording = null;
    this.notifyRecording();
    const durationSecs = Math.max(this.clockSecs - current.clockStart, (this.now() - current.startedAt) / 1000);
    return Promise.resolve({ path: current.path, durationSecs, bytes: Math.round(durationSecs * 48_000 * 2 * 3) + 44, overruns: 0, limitReached: false });
  }

  getRecording(): RecordingState {
    return this.recording ? { startedAt: this.recording.startedAt, path: this.recording.path, label: this.recording.label } : null;
  }

  /** A demonstração não grava nada, então nenhuma gravação termina sozinha. */
  subscribeRecordingEnded(listener: (ended: RecordingEnded) => void): () => void {
    this.recordingEndedListeners.add(listener);
    return () => { this.recordingEndedListeners.delete(listener); };
  }

  subscribeRecording(listener: (state: RecordingState) => void): () => void {
    this.recordingListeners.add(listener);
    return () => { this.recordingListeners.delete(listener); };
  }

  private notifyRecording() {
    const state = this.getRecording();
    for (const listener of this.recordingListeners) listener(state);
    this.emit();
  }

  private setPreview(state: PreviewState) {
    this.previewState = state;
    for (const listener of this.previewListeners) listener(state);
  }

  // ---------- subscription ----------
  subscribe(listener: EngineListener): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    this.ensureTimer();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.stopTimer();
    };
  }

  getSnapshot(): EngineSnapshot { return this.snapshot; }

  dispose(): void {
    this.stopTimer();
    this.listeners.clear();
    this.previewListeners.clear();
    this.recordingListeners.clear();
    this.recordingEndedListeners.clear();
  }

  /** Avança a simulação `dtSecs` segundos (o timer chama isto; os testes chamam direto). */
  tick(dtSecs: number): void {
    const dt = clamp(dtSecs, 0, 0.25);
    this.clockSecs += dt;
    for (const d of this.decks) {
      if (!d.source || !d.playing || d.scratching) { d.jogNudge *= 0.8; continue; }
      d.positionSecs += dt * d.tempoRatio * (1 + d.jogNudge);
      d.jogNudge *= 0.8;
      if (d.loop?.active && d.positionSecs >= d.loop.endSecs) {
        const length = d.loop.endSecs - d.loop.startSecs;
        d.positionSecs = length > 0 ? d.loop.startSecs + ((d.positionSecs - d.loop.startSecs) % length) : d.loop.startSecs;
      }
      if (d.positionSecs >= d.durationSecs) { d.positionSecs = d.durationSecs; d.playing = false; d.ended = true; }
    }
    // Decks em SYNC acompanham o andamento do mestre, dentro da faixa de pitch.
    for (const d of this.decks) {
      const master = d.syncedTo === null ? undefined : this.decks[d.syncedTo];
      if (!master?.source || !(d.bpm > 0)) continue;
      const ratio = ((master.bpm * master.tempoRatio) / d.bpm) * d.syncFold;
      d.tempoRatio = d.syncRange === undefined ? ratio : clamp(ratio, 1 - d.syncRange, 1 + d.syncRange);
    }
    if (this.preview && this.clockSecs >= this.preview.endsAt) {
      this.preview = null;
      this.setPreview(null);
    }
    for (const voice of this.pads.values()) {
      voice.level *= Math.pow(0.02, dt); // ~1 s de decaimento
      const repeat = voice.repeat;
      if (repeat && voice.held && this.clockSecs >= repeat.nextAt) {
        voice.level = repeat.velocity / 127;
        this.repeatCount += 1;
        repeat.nextAt += this.repeatInterval(repeat.division);
      }
    }
    this.emit();
    if (this.listeners.size === 0 && !this.preview) this.stopTimer();
  }

  // ---------- internals ----------
  private repeatInterval(division: NoteRepeatDivision) {
    return beatsToSecs(DIVISION_BEATS[division], this.bpm);
  }

  private voice(bank: PadBank, pad: PadIndex): PadVoice {
    const key = `${bank}:${pad}`;
    let voice = this.pads.get(key);
    if (!voice) { voice = { level: 0, repeat: null, held: false }; this.pads.set(key, voice); }
    return voice;
  }

  private ifLoaded(deck: DeckIndex, fn: (d: DeckState) => void) {
    const d = this.decks[deck];
    if (!d.source) return;
    fn(d);
    this.emit();
  }

  private ensureTimer() {
    if (this.timer || this.intervalMs <= 0) return;
    this.lastTick = this.now();
    this.timer = setInterval(() => {
      const now = this.now();
      this.tick((now - this.lastTick) / 1000);
      this.lastTick = now;
    }, this.intervalMs);
  }

  private stopTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private emit() {
    this.snapshot = this.buildSnapshot();
    for (const listener of this.listeners) listener(this.snapshot);
  }

  private buildSnapshot(): EngineSnapshot {
    const gains = crossfaderGains(this.crossfader, this.curve);
    const xfGain = [gains.a, gains.b, 1, 1];
    let master = 0;
    let cue = 0;
    const decks: DeckSnapshot[] = this.decks.map((d, i) => {
      const eqAvg = (d.eq[0] * 0.5 + d.eq[1] * 0.3 + d.eq[2] * 0.2);
      const trim = Math.pow(10, d.trimDb / 20);
      const pre = d.playing && d.source ? peakAt(d.peaks, d.positionSecs) * eqAvg * trim * (1 - Math.abs(d.filter) * 0.4) : 0;
      const vu = clamp(pre * faderGain(d.fader), 0, 1);
      master = Math.max(master, vu * xfGain[i]);
      if (d.pfl) cue = Math.max(cue, pre);
      return {
        loaded: Boolean(d.source), title: d.title, artist: d.artist, coverSeed: d.coverSeed, coverUrl: d.coverUrl,
        positionSecs: d.positionSecs, durationSecs: d.durationSecs, playing: d.playing,
        bpm: d.bpm, effectiveBpm: d.bpm * d.tempoRatio, key: d.key, tempoRatio: d.tempoRatio, keylock: d.keylock,
        loop: d.loop ? { ...d.loop } : null, hotCues: [...d.hotCues], vu, peaks: d.peaks, pfl: d.pfl,
        synced: d.syncedTo !== null, ended: d.ended,
      };
    });
    for (const voice of this.pads.values()) master = Math.max(master, voice.level * 0.9);
    if (this.preview) master = Math.max(master, 0.45 + 0.2 * Math.abs(Math.sin((this.clockSecs - this.preview.startedAt) * 7)));
    return {
      decks, masterVu: clamp(master * this.masterVolume, 0, 1), cueVu: clamp(cue * this.cueVolume, 0, 1), crossfader: this.crossfader, xruns: 0,
      previewing: this.previewState, recording: this.getRecording(),
    };
  }
}
