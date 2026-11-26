import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import type { Pattern } from '../../code/ast';
import { NativePatternService } from '../../code/native-pattern-service';
import { DemoPatternService, type PatternService } from '../../code/pattern-service';
import { loadNativeModule, outputChangeStoppedPlayback } from '../../engine/native-engine';
import type { SarauEngine } from '../../engine/types';
import { stepAtCycle } from './step-pattern';

const PAD_PATTERN_SLOT = 1;
const BEATS_PER_CYCLE = 4;
const PLAYHEAD_REFRESH_MS = 32;

export function usePadSequence(engine: SarauEngine, pattern: Pattern | null, bpm: number, active: boolean, showPlayhead: boolean) {
  const native = useMemo(() => engine.kind === 'native' ? loadNativeModule() : null, [engine]);
  const service = useMemo<PatternService>(() => native ? new NativePatternService(native, PAD_PATTERN_SLOT)
    : new DemoPatternService(() => {}), [native]);
  const scheduled = useRef<Pattern | null>(null);
  const [playing, setPlaying] = useState(false);
  const [playbackError, setPlaybackError] = useState(false);
  const [currentStep, setCurrentStep] = useState<number | null>(null);
  const cps = bpm / (60 * BEATS_PER_CYCLE);

  const stop = useCallback(() => {
    if (scheduled.current) service.stop();
    scheduled.current = null;
    setPlaying(false);
    setCurrentStep(null);
    setPlaybackError(false);
  }, [service]);

  const silence = useCallback(() => {
    stop();
    if (native) native.silence?.() ?? native.command('{"type":"silence"}', -1);
  }, [native, stop]);

  const start = () => {
    if (!active || !pattern || AppState.currentState === 'background') return;
    service.setCps(cps);
    const accepted = service.schedule(pattern, 'now', true);
    scheduled.current = accepted ? pattern : null;
    setPlaying(accepted);
    setPlaybackError(!accepted);
  };

  // The app-wide audio boundary handles the native cut on mode changes and background.
  useEffect(() => {
    if (!active) {
      stop();
      return;
    }
    const visibility = AppState.addEventListener('change', state => {
      if (state === 'background') stop();
    });
    const output = native?.addListener('onOutputChange', event => {
      if (outputChangeStoppedPlayback(event)) stop();
    });
    return () => { visibility.remove(); output?.remove(); };
  }, [active, native, stop]);

  useEffect(() => () => { if (scheduled.current) service.stop(); }, [service]);

  useEffect(() => {
    if (active && playing) service.setCps(cps);
  }, [active, cps, playing, service]);

  useEffect(() => {
    if (!active || !playing || pattern === scheduled.current) return;
    if (!pattern) {
      silence();
      return;
    }
    const accepted = service.schedule(pattern, 'cycle');
    if (accepted) scheduled.current = pattern;
    setPlaybackError(!accepted);
  }, [active, pattern, playing, service, silence]);

  useEffect(() => {
    if (!active || !playing || !showPlayhead) return;
    const refresh = () => setCurrentStep(stepAtCycle(service.currentCycle()));
    refresh();
    const timer = setInterval(refresh, PLAYHEAD_REFRESH_MS);
    return () => clearInterval(timer);
  }, [active, playing, service, showPlayhead]);

  return { start, stop, silence, playing, playbackError, currentStep };
}
