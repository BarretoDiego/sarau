import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useSharedValue, type SharedValue } from 'react-native-reanimated';
import { DEMO_MODE } from '../config/env';
import { DemoEngine } from './demo-engine';
import { createNativeEngine, loadNativeModule } from './native-engine';
import type { DeckIndex, EngineSnapshot, SarauEngine } from './types';

export type * from './types';

/** Escolhe o motor: nativo quando o módulo existe e não estamos em DEMO_MODE; senão a simulação. */
export function createEngine(): SarauEngine {
  if (!DEMO_MODE) {
    const native = loadNativeModule();
    if (native) return createNativeEngine(native);
  }
  return new DemoEngine();
}

const EngineContext = createContext<SarauEngine | null>(null);

export function EngineProvider({ children, engine: injected }: { children: ReactNode; engine?: SarauEngine }) {
  const engine = useMemo(() => injected ?? createEngine(), [injected]);
  useEffect(() => () => engine.dispose(), [engine]);
  return <EngineContext.Provider value={engine}>{children}</EngineContext.Provider>;
}

export function useEngine(): SarauEngine {
  const engine = useContext(EngineContext);
  if (!engine) throw new Error('useEngine fora do EngineProvider');
  return engine;
}

/**
 * Lê uma fatia do snapshot com re-render limitado (padrão 12 Hz) e só quando o valor muda.
 * Para animação contínua (prato, waveform) use `useDeckMotion`, que não re-renderiza.
 */
export function useEngineState<T>(select: (snapshot: EngineSnapshot) => T, hz = 12, equal: (a: T, b: T) => boolean = Object.is): T {
  const engine = useEngine();
  const selectRef = useRef(select);
  selectRef.current = select;
  const [value, setValue] = useState(() => select(engine.getSnapshot()));
  const last = useRef({ value, at: 0 });
  useEffect(() => {
    const minGap = 1000 / hz;
    return engine.subscribe(snapshot => {
      const next = selectRef.current(snapshot);
      const now = Date.now();
      if (equal(next, last.current.value) || now - last.current.at < minGap) return;
      last.current = { value: next, at: now };
      setValue(next);
    });
  }, [engine, hz, equal]);
  return value;
}

export type DeckMotion = {
  position: SharedValue<number>;
  duration: SharedValue<number>;
  vu: SharedValue<number>;
  playing: SharedValue<number>;
  /** Razão de tempo, para a velocidade visual do prato. */
  tempo: SharedValue<number>;
};

/** Valores compartilhados (Reanimated) atualizados a cada snapshot, lidos pelo Skia na thread de UI. */
export function useDeckMotion(deck: DeckIndex): DeckMotion {
  const engine = useEngine();
  const position = useSharedValue(0);
  const duration = useSharedValue(0);
  const vu = useSharedValue(0);
  const playing = useSharedValue(0);
  const tempo = useSharedValue(1);
  useEffect(() => engine.subscribe(snapshot => {
    const d = snapshot.decks[deck];
    if (!d) return;
    position.value = d.positionSecs;
    duration.value = d.durationSecs;
    vu.value = d.vu;
    playing.value = d.playing ? 1 : 0;
    tempo.value = d.tempoRatio;
  }), [engine, deck, position, duration, vu, playing, tempo]);
  return { position, duration, vu, playing, tempo };
}

export function useMasterVu(): SharedValue<number> {
  const engine = useEngine();
  const vu = useSharedValue(0);
  useEffect(() => engine.subscribe(snapshot => { vu.value = snapshot.masterVu; }), [engine, vu]);
  return vu;
}
