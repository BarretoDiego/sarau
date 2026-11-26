import { useCallback, useMemo, useState } from 'react';
import { useEngine } from '../../engine';
import type { CrossfaderCurve, DeckIndex } from '../../engine/types';

type Eq = [number, number, number];

export type MixerState = {
  eq: Eq[];
  filter: number[];
  fader: number[];
  crossfader: number;
  curve: CrossfaderCurve;
  setEq: (deck: DeckIndex, band: 0 | 1 | 2, value: number) => void;
  setFilter: (deck: DeckIndex, value: number) => void;
  setFader: (deck: DeckIndex, value: number) => void;
  setCrossfader: (value: number) => void;
  setCurve: (curve: CrossfaderCurve) => void;
};

/**
 * Posições dos controles do mixer (a UI é dona delas; o motor só recebe os comandos).
 * Valores contínuos: o React re-renderiza o controle tocado, o motor recebe o novo ganho na hora.
 */
export function useMixerState(): MixerState {
  const engine = useEngine();
  const [eq, setEqState] = useState<Eq[]>([[1, 1, 1], [1, 1, 1], [1, 1, 1], [1, 1, 1]]);
  const [filter, setFilterState] = useState([0, 0, 0, 0]);
  const [fader, setFaderState] = useState([1, 1, 1, 1]);
  const [crossfader, setCrossfaderState] = useState(0);
  const [curve, setCurveState] = useState<CrossfaderCurve>('smooth');

  const setEq = useCallback((deck: DeckIndex, band: 0 | 1 | 2, value: number) => {
    setEqState(current => {
      const next = current.map(row => [...row] as Eq);
      next[deck][band] = value;
      engine.setEq(deck, next[deck][0], next[deck][1], next[deck][2]);
      return next;
    });
  }, [engine]);
  const setFilter = useCallback((deck: DeckIndex, value: number) => {
    // Zona morta no centro: o knob "encaixa" no desligado.
    const v = Math.abs(value) < 0.04 ? 0 : value;
    engine.setFilter(deck, v);
    setFilterState(current => current.map((old, i) => (i === deck ? v : old)));
  }, [engine]);
  const setFader = useCallback((deck: DeckIndex, value: number) => {
    engine.setFader(deck, value);
    setFaderState(current => current.map((old, i) => (i === deck ? value : old)));
  }, [engine]);
  const setCrossfader = useCallback((value: number) => {
    const v = Math.abs(value) < 0.03 ? 0 : value;
    engine.setCrossfader(v);
    setCrossfaderState(v);
  }, [engine]);
  const setCurve = useCallback((next: CrossfaderCurve) => {
    engine.setCrossfaderCurve(next);
    setCurveState(next);
  }, [engine]);

  return useMemo(() => ({ eq, filter, fader, crossfader, curve, setEq, setFilter, setFader, setCrossfader, setCurve }),
    [eq, filter, fader, crossfader, curve, setEq, setFilter, setFader, setCrossfader, setCurve]);
}
