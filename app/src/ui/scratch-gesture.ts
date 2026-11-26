import { useEffect, useMemo } from 'react';
import { useEngine } from '../engine';
import type { DeckIndex } from '../engine/types';
import { createDeckGesture } from './deck-gesture';

export function useScratchGesture(deck: DeckIndex) {
  const engine = useEngine();
  const gesture = useMemo(() => createDeckGesture(engine, deck), [deck, engine]);

  useEffect(() => gesture.end, [gesture]);

  return gesture;
}
