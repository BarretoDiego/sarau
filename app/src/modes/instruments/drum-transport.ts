import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import type { Pattern } from '../../code/ast';
import { NativePatternService } from '../../code/native-pattern-service';
import { DemoPatternService } from '../../code/pattern-service';
import { useEngine } from '../../engine';
import { loadNativeModule, outputChangeStoppedPlayback } from '../../engine/native-engine';
import { DRUM_PATTERN_SLOT, DRUM_STEP_COUNT } from './drum-pattern';
import type { InstrumentPlayback } from './instrument-playback';

export function useDrumTransport(pattern: Pattern | null, bpm: number, active: boolean, audio: InstrumentPlayback) {
  const enabled = active && audio.enabled;
  const engine = useEngine();
  const native = useMemo(() => engine.kind === 'native' ? loadNativeModule() : null, [engine]);
  const service = useMemo(() => {
    if (native) return new NativePatternService(native, DRUM_PATTERN_SLOT);
    return engine.kind === 'demo' ? new DemoPatternService(() => {}) : null;
  }, [native, engine.kind]);
  const current = useRef<{ pattern: Pattern; run: string } | null>(null);
  const audioRef = useRef(audio);
  audioRef.current = audio;
  const [playing, setPlaying] = useState(false);
  const [step, setStep] = useState<number | null>(null);
  const [error, setError] = useState(false);
  const cps = bpm / 240;

  const stop = useCallback((silence: boolean) => {
    const previous = current.current;
    if (previous) {
      current.current = null;
      service?.stop();
      if (silence) audioRef.current.stop();
      else audioRef.current.endDrumRun(previous.run);
    }
    setPlaying(false);
    setStep(null);
    setError(false);
  }, [service]);

  const start = () => {
    if (!enabled || !pattern || !service || current.current || AppState.currentState === 'background' || AppState.currentState === 'inactive') return;
    service.setCps(cps);
    const run = audioRef.current.startDrumRun(id => service.schedule({ ...pattern, id }, 'now', true));
    current.current = run ? { pattern, run } : null;
    setPlaying(run !== null);
    setError(run === null);
  };

  useLayoutEffect(() => {
    if (!enabled) {
      // The session already silences the engine before a take or mode change.
      // A second global stop here would revoke the take queued in that handoff.
      stop(false);
      return;
    }
    const visibility = AppState.addEventListener('change', state => {
      if (state !== 'active') stop(true);
    });
    const output = native?.addListener('onOutputChange', event => {
      if (outputChangeStoppedPlayback(event)) stop(false);
    });
    return () => { visibility.remove(); output?.remove(); };
  }, [enabled, native, stop]);

  useEffect(() => () => {
    const previous = current.current;
    if (!previous) return;
    current.current = null;
    service?.stop();
    audioRef.current.endDrumRun(previous.run);
  }, [service]);

  useEffect(() => {
    if (enabled && playing) service?.setCps(cps);
  }, [enabled, playing, service, cps]);

  useEffect(() => {
    const previous = current.current;
    if (!enabled || !playing || !previous || pattern === previous.pattern) return;
    if (!pattern) {
      stop(true);
      return;
    }
    const accepted = service?.schedule({ ...pattern, id: previous.run }, 'cycle') ?? false;
    if (accepted) current.current = { ...previous, pattern };
    setError(!accepted);
  }, [enabled, playing, pattern, service, stop]);

  useEffect(() => {
    if (!enabled || !playing) return;
    const refresh = () => {
      const cycle = service?.currentCycle();
      if (cycle === null || cycle === undefined) {
        stop(false);
        return;
      }
      setStep(Math.floor((cycle % 1) * DRUM_STEP_COUNT));
    };
    refresh();
    const timer = setInterval(refresh, 33);
    return () => clearInterval(timer);
  }, [enabled, playing, service, stop]);

  return { demo: engine.kind === 'demo', playing, step, error, start, halt: () => stop(true) };
}
