import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AccessibilityInfo, AppState } from 'react-native';
import type { EngineEvent } from '../../../modules/sarau-engine';
import { DEMO_MODE } from '../../config/env';
import { useEngine } from '../../engine';
import { loadNativeModule, outputChangeStoppedPlayback } from '../../engine/native-engine';
import { useRouter } from '../../nav/router';
import { alertRecordingSaved } from '../../ui/record-button';
import { DrumTakeEvents } from './drum-take';
import {
  finishTake, InstrumentCueQueue, instrumentHits, instrumentPad, instrumentReplayStatus, type InstrumentNote,
  type InstrumentPlayback, type InstrumentReplay, type InstrumentTake, type InstrumentVoice, type RecordedNote,
} from './instrument-playback';
import { TakeAudio, type TakeAudioStart } from './take-audio';

type KitState = 'idle' | 'loading' | 'ready' | 'failed' | 'demo' | 'unavailable';
type Capture = {
  startFrame: number; sampleRate: number; bpm: number; notes: RecordedNote[];
  held: Map<number, RecordedNote>; drums: DrumTakeEvents;
};

type InstrumentsSession = {
  kit: KitState;
  prepare(): void;
  audio: InstrumentPlayback;
  error: string | null;
  recording: boolean;
  /**
   * Áudio da tomada em curso: `recording` (a tomada grava o master; `path` é o arquivo), `midi-only`
   * (outra gravação já estava em curso e segue intacta), `failed`, ou null antes de o motor responder.
   */
  takeAudio: TakeAudioStart | null;
  /** Início/fim do áudio da tomada em andamento: o botão da tomada espera. */
  takeBusy: boolean;
  toggleRecording(bpm?: number): void;
  take: InstrumentTake | null;
  playingTake: boolean;
  takeError: string | null;
  playTake(): void;
};

const InstrumentsContext = createContext<InstrumentsSession | null>(null);
const SILENCE = '{"type":"silence"}';
const LOOKAHEAD_MS = 100;
const TICK_MS = 24;
const REPLAY_TAIL_GRACE_MS = 450;
const REPLAY_TIMEOUT_MARGIN_MS = 3_000;

function elapsed(capture: Capture, frame: number) {
  return Math.max(0, frame - capture.startFrame) * 1000 / capture.sampleRate;
}

function closeCaptureNotes(capture: Capture, frame: number) {
  const end = elapsed(capture, frame);
  capture.held.forEach(note => { note.durationMs = Math.max(15, end - note.offsetMs); });
  capture.held.clear();
  capture.notes = finishTake(capture.notes, end);
}

export function InstrumentSessionProvider({ children }: { children: ReactNode }) {
  const engine = useEngine();
  const { route } = useRouter();
  const native = useMemo(() => engine.kind === 'native' ? loadNativeModule() : null, [engine]);
  const [kit, setKit] = useState<KitState>(native ? 'idle' : DEMO_MODE ? 'demo' : 'unavailable');
  const [error, setError] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const [takeAudio, setTakeAudio] = useState<TakeAudioStart | null>(null);
  const [takeBusy, setTakeBusy] = useState(false);
  const takeAudioRecorder = useMemo(() => new TakeAudio(engine, 'instrumentos', setTakeBusy), [engine]);
  const [take, setTake] = useState<InstrumentTake | null>(null);
  const [playingTake, setPlayingTake] = useState(false);
  const [takeError, setTakeError] = useState<string | null>(null);
  const kitJob = useRef<number | null>(null);
  const kitTimeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const heldPads = useRef(new Map<number, number>());
  const capture = useRef<Capture | null>(null);
  const drumRun = useRef<string | null>(null);
  const drumRunNumber = useRef(0);
  const takeNumber = useRef(0);
  const [events] = useState(() => new InstrumentCueQueue());
  const replaying = useRef<InstrumentReplay | null>(null);
  const ticker = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const activeRoute = useRef(route);
  activeRoute.current = route;
  const previousRoute = useRef(route);

  /** Para só o áudio que a tomada iniciou (nunca uma gravação do DJ ou de outro modo). */
  const stopTakeAudio = useCallback(() => {
    setTakeAudio(null);
    if (!takeAudioRecorder.path && !takeAudioRecorder.busy) return;
    void takeAudioRecorder.stop().then(result => { if (result) alertRecordingSaved(result); }, () => {
      // O módulo nativo já pode tê-la finalizado (segundo plano): o aviso vem do indicador global.
    });
  }, [takeAudioRecorder]);

  /** Fecha a tomada: o MIDI e o áudio que ela gravou terminam juntos (botão, troca de tela, segundo plano, saída perdida). */
  const finishRecording = useCallback(() => {
    stopTakeAudio();
    const current = capture.current;
    if (!current) return;
    capture.current = null;
    const frame = native?.snapshot()?.frame ?? current.startFrame;
    current.notes = current.notes.concat(current.drums.notes(frame));
    closeCaptureNotes(current, frame);
    const notes = current.notes;
    if (notes.length) {
      setTakeError(null);
      setTake({ id: ++takeNumber.current, createdAt: Date.now(), bpm: current.bpm, notes });
    }
    setRecording(false);
  }, [native, stopTakeAudio]);

  const startDrumRun = useCallback((schedule: (run: string) => boolean) => {
    if (activeRoute.current !== 'instruments' || drumRun.current) return null;
    const run = `instrument-drums-${++drumRunNumber.current}`;
    const current = capture.current;
    const frame = current && (native?.snapshot()?.frame ?? current.startFrame);
    if (!schedule(run)) return null;
    drumRun.current = run;
    if (current && frame !== null) current.drums.start(run, frame);
    return run;
  }, [native]);

  const endDrumRun = useCallback((run: string) => {
    if (run !== drumRun.current) return;
    drumRun.current = null;
    const current = capture.current;
    if (current) current.drums.stop(run, native?.snapshot()?.frame ?? current.startFrame);
  }, [native]);

  const stop = useCallback(() => {
    clearInterval(ticker.current);
    ticker.current = undefined;
    events.clear();
    replaying.current = null;
    heldPads.current.clear();
    const current = capture.current;
    if (current) closeCaptureNotes(current, native?.snapshot()?.frame ?? current.startFrame);
    setPlayingTake(false);
    if (drumRun.current) endDrumRun(drumRun.current);
    if (native) native.silence?.() ?? native.command(SILENCE, -1);
  }, [endDrumRun, events, native]);

  useEffect(() => {
    if (!native) return;
    const sub = native.addListener('onEngineEvent', ({ json }) => {
      let event: EngineEvent;
      try { event = JSON.parse(json) as EngineEvent; } catch { return; }
      if ((event.type === 'instrumentKitReady' || event.type === 'instrumentKitFailed') && event.job === kitJob.current) {
        clearTimeout(kitTimeout.current);
        kitJob.current = null;
        setKit(event.type === 'instrumentKitReady' ? 'ready' : 'failed');
      }
      if (event.type === 'patternEvent') capture.current?.drums.add(event);
    });
    const output = native.addListener('onOutputChange', event => {
      if (outputChangeStoppedPlayback(event)) {
        if (activeRoute.current === 'instruments' || activeRoute.current === 'studio') {
          const interruptedTake = replaying.current !== null;
          stop();
          finishRecording();
          if (interruptedTake) setTakeError('A reprodução da tomada foi interrompida. Tente novamente.');
        }
      }
    });
    return () => {
      sub.remove();
      output.remove();
      clearTimeout(kitTimeout.current);
      clearInterval(ticker.current);
    };
  }, [finishRecording, native, stop]);

  const prepare = useCallback(() => {
    if (!native || kitJob.current !== null || kit === 'ready') return;
    const job = native.command('{"type":"prepareInstruments"}', -1);
    if (job <= 0) { setKit('failed'); return; }
    kitJob.current = job;
    setKit('loading');
    kitTimeout.current = setTimeout(() => {
      kitJob.current = null;
      setKit('failed');
    }, 12_000);
  }, [kit, native]);

  const send = useCallback((pad: number, velocity: number | null, frame = -1) => {
    if (!native) return kit === 'demo';
    const status = velocity === null ? native.padOff(pad, frame) : native.padOn(pad, velocity, frame);
    return status >= 0;
  }, [kit, native]);

  const pulse = useCallback(() => {
    const reportError = replaying.current ? setTakeError : setError;
    const snapshot = native?.snapshot();
    if (!snapshot?.running) {
      stop();
      reportError('A saída de áudio ficou indisponível.');
      return false;
    }
    const horizon = snapshot.frame + Math.ceil(snapshot.sampleRate * LOOKAHEAD_MS / 1000);
    if (!events.flush(snapshot.frame, horizon, heldPads.current, send)) {
      stop();
      reportError('A saída de áudio recusou a reprodução. Tente novamente.');
      return false;
    }
    if (replaying.current) {
      const status = instrumentReplayStatus(replaying.current, snapshot, events.pending, performance.now());
      if (status !== 'playing') {
        stop();
        if (status === 'stalled') setTakeError('A reprodução da tomada perdeu a comunicação com o motor de áudio.');
        return status === 'complete';
      }
    } else if (!events.pending) {
      clearInterval(ticker.current);
      ticker.current = undefined;
    }
    return true;
  }, [events, native, send, stop]);

  const queue = useCallback((notes: readonly InstrumentNote[], replay: boolean) => {
    if (kit === 'demo') return !replay;
    if (kit !== 'ready') return false;
    const snapshot = native?.snapshot();
    if (!snapshot?.running || snapshot.sampleRate <= 0) {
      const reportError = replay ? setTakeError : setError;
      reportError('A saída de áudio ficou indisponível.');
      return false;
    }
    const hits = instrumentHits(notes);
    if (!hits.length) return false;
    const baseFrame = snapshot.frame + Math.max(1, Math.ceil(snapshot.sampleRate * 0.018));
    const lastFrame = events.enqueue(hits, baseFrame, snapshot.sampleRate);
    if (replay) {
      const durationMs = (lastFrame - snapshot.frame) * 1000 / snapshot.sampleRate;
      replaying.current = {
        earliestEndFrame: lastFrame + Math.ceil(snapshot.sampleRate * REPLAY_TAIL_GRACE_MS / 1000),
        timeoutAt: performance.now() + durationMs + REPLAY_TIMEOUT_MARGIN_MS,
      };
    }
    if (ticker.current === undefined) {
      const scheduledRoute = activeRoute.current;
      const timer = setInterval(() => {
        if (ticker.current === timer && activeRoute.current === scheduledRoute) pulse();
      }, TICK_MS);
      ticker.current = timer;
    }
    if (!pulse()) return false;
    if (!replay) setError(null);
    const current = capture.current;
    if (current && !replay) {
      const first = elapsed(current, baseFrame);
      for (const note of notes) {
        if (instrumentPad(note.voice, note.note) === null) continue;
        current.notes.push({ ...note, velocity: note.velocity ?? 0.8, offsetMs: first + (note.offsetMs ?? 0), durationMs: note.durationMs ?? 180 });
      }
    }
    return true;
  }, [events, kit, native, pulse]);

  const noteOn = useCallback((voice: InstrumentVoice, note: number, velocity = 0.8) => {
    if (activeRoute.current !== 'instruments' || replaying.current !== null || kit !== 'ready' && kit !== 'demo') return false;
    const pad = instrumentPad(voice, note);
    if (pad === null || !Number.isFinite(velocity)) return false;
    const count = heldPads.current.get(pad) ?? 0;
    const level = Math.min(1, Math.max(0, velocity));
    if (!count && !send(pad, level)) {
      setError('A saída de áudio recusou a nota. Tente novamente.');
      return false;
    }
    setError(null);
    if (voice !== 'drums') heldPads.current.set(pad, count + 1);
    const current = capture.current;
    if (current && !count) {
      const frame = native?.snapshot()?.frame ?? current.startFrame;
      const item = { voice, note, velocity: level, offsetMs: elapsed(current, frame), durationMs: 120 };
      current.notes.push(item);
      if (voice !== 'drums') current.held.set(pad, item);
    }
    return true;
  }, [kit, native, send]);

  const noteOff = useCallback((voice: InstrumentVoice, note: number) => {
    if (activeRoute.current !== 'instruments' || replaying.current !== null || voice === 'drums') return;
    const pad = instrumentPad(voice, note);
    if (pad === null) return;
    const count = heldPads.current.get(pad);
    if (!count) return;
    if (count > 1) { heldPads.current.set(pad, count - 1); return; }
    // Reconcile scheduled onsets at the engine cursor before giving up the last live hold.
    if (events.pending && !pulse()) return;
    heldPads.current.delete(pad);
    if (!events.isSounding(pad) && !send(pad, null)) {
      stop();
      setError('A saída de áudio recusou a nota. Tente novamente.');
      return;
    }
    const current = capture.current;
    const item = current?.held.get(pad);
    if (current && item) {
      const frame = native?.snapshot()?.frame ?? current.startFrame;
      item.durationMs = Math.max(15, elapsed(current, frame) - item.offsetMs);
      current.held.delete(pad);
    }
  }, [events, native, pulse, send, stop]);

  const playNotes = useCallback((notes: readonly InstrumentNote[]) => (
    activeRoute.current === 'instruments' && replaying.current === null && queue(notes, false)
  ), [queue]);

  const toggleRecording = useCallback((bpm = 120) => {
    // Um toque duplo antes de o motor confirmar o áudio não dessincroniza MIDI e WAV.
    if (takeAudioRecorder.busy) return;
    if (capture.current) { finishRecording(); return; }
    if (activeRoute.current !== 'instruments' || kit !== 'ready' || replaying.current !== null) return;
    const snapshot = native?.snapshot();
    if (!snapshot?.running || snapshot.sampleRate <= 0) {
      setError('A saída de áudio ficou indisponível.');
      return;
    }
    const drums = new DrumTakeEvents(snapshot.frame, snapshot.sampleRate);
    if (drumRun.current) drums.start(drumRun.current, snapshot.frame);
    const started: Capture = {
      startFrame: snapshot.frame, sampleRate: snapshot.sampleRate, bpm: Number.isFinite(bpm) && bpm > 0 ? bpm : 120,
      notes: [], held: new Map(), drums,
    };
    capture.current = started;
    setRecording(true);
    setTakeAudio(null);
    // O áudio só começa depois que o MIDI começou, e só se nenhuma outra gravação estiver em curso.
    void takeAudioRecorder.start().then(result => {
      if (capture.current !== started) return; // a tomada já terminou: `finishRecording` parou o áudio na fila
      setTakeAudio(result);
      if (result.kind === 'midi-only') {
        AccessibilityInfo.announceForAccessibility('A tomada grava só o MIDI. A gravação de áudio em curso continua.');
      } else if (result.kind === 'failed') {
        setError(`A tomada grava só o MIDI: ${result.message}`);
      }
    });
  }, [finishRecording, kit, native, takeAudioRecorder]);

  const playTake = useCallback(() => {
    if (activeRoute.current !== 'instruments' && activeRoute.current !== 'studio') return;
    if (replaying.current !== null) { stop(); return; }
    if (!take || capture.current) return;
    stop();
    setTakeError(null);
    if (queue(take.notes, true)) setPlayingTake(true);
  }, [queue, stop, take]);

  useEffect(() => {
    const playingRoute = route === 'instruments' || route === 'studio';
    const last = previousRoute.current;
    previousRoute.current = route;
    if (last !== route && (last === 'instruments' || last === 'studio')) {
      clearInterval(ticker.current);
      ticker.current = undefined;
      events.clear();
      replaying.current = null;
      heldPads.current.clear();
      finishRecording();
      setPlayingTake(false);
      setError(null);
    }
    const sub = AppState.addEventListener('change', value => {
      if (playingRoute && activeRoute.current === route && value === 'background') {
        stop();
        finishRecording();
      }
    });
    return () => sub.remove();
  }, [events, finishRecording, route, stop]);

  const audio = useMemo(() => ({
    enabled: (kit === 'ready' || kit === 'demo') && !playingTake, noteOn, noteOff, playNotes, startDrumRun, endDrumRun, stop,
  }), [endDrumRun, kit, noteOn, noteOff, playNotes, playingTake, startDrumRun, stop]);
  const value = useMemo(() => ({ kit, prepare, audio, error, recording, takeAudio, takeBusy, toggleRecording, take, playingTake, takeError, playTake }),
    [audio, error, kit, playTake, playingTake, prepare, recording, take, takeAudio, takeBusy, takeError, toggleRecording]);
  return <InstrumentsContext.Provider value={value}>{children}</InstrumentsContext.Provider>;
}

export function useInstruments(): InstrumentsSession {
  const value = useContext(InstrumentsContext);
  if (!value) throw new Error('useInstruments fora de InstrumentSessionProvider');
  return value;
}
