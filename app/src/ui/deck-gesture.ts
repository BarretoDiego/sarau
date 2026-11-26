import type { DeckIndex, SarauEngine } from '../engine/types';

type Mode = 'scratch' | 'jog';
type GestureEngine = Pick<SarauEngine, 'scratchStart' | 'scratchMove' | 'scratchEnd' | 'jog'>;

const owners = new WeakMap<GestureEngine, Map<DeckIndex, symbol>>();
const IDLE_MS = 45;

/** Each surface owns at most one deck gesture, independently of the other decks. */
export function createDeckGesture(engine: GestureEngine, deck: DeckIndex) {
  let mode: Mode | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const token = Symbol();
  const move = (value: number) => {
    if (mode === 'scratch') engine.scratchMove(deck, value);
    else if (mode === 'jog') engine.jog(deck, value);
  };

  return {
    start(nextMode: Mode = 'scratch') {
      let deckOwners = owners.get(engine);
      if (!deckOwners) {
        deckOwners = new Map();
        owners.set(engine, deckOwners);
      }
      if (deckOwners.has(deck)) return false;
      deckOwners.set(deck, token);
      mode = nextMode;
      if (mode === 'scratch') engine.scratchStart(deck);
      return true;
    },
    move(value: number) {
      if (!mode) return;
      clearTimeout(idle);
      move(value);
      // The engine holds the last rate until another command changes it.
      idle = value === 0 ? undefined : setTimeout(() => move(0), IDLE_MS);
    },
    end() {
      if (!mode) return;
      clearTimeout(idle);
      idle = undefined;
      if (mode === 'scratch') engine.scratchEnd(deck);
      else engine.jog(deck, 0);
      mode = undefined;
      const deckOwners = owners.get(engine);
      if (deckOwners?.get(deck) === token) deckOwners.delete(deck);
    },
  };
}
