import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import type { LibraryTrack } from '../library/types';

export type Route = 'home' | 'dj' | 'pads' | 'studio' | 'code' | 'instruments' | 'settings' | 'pairing';

/** Pedidos vindos de deep links ou de outra tela, consumidos pelo modo de destino. */
export type Intent =
  | { kind: 'dj-load'; track: LibraryTrack; deck: 0 | 1 | null }
  | { kind: 'pads-sample'; track: LibraryTrack; bank: number | null; pad: number | null }
  | { kind: 'pair'; uri: string };

type RouterValue = {
  route: Route;
  stack: Route[];
  go: (route: Route) => void;
  back: () => void;
  intent: Intent | null;
  send: (intent: Intent) => void;
  consume: () => void;
};

const RouterContext = createContext<RouterValue | null>(null);

/** Navegação em estado simples (como o Vitrola): uma pilha; a tela inicial é o seletor de modos. */
export function RouterProvider({ children }: { children: ReactNode }) {
  const [stack, setStack] = useState<Route[]>(['home']);
  const [intent, setIntent] = useState<Intent | null>(null);
  const go = useCallback((route: Route) => setStack(current => (current[current.length - 1] === route ? current : [...current.filter(r => r !== route), route])), []);
  const back = useCallback(() => setStack(current => (current.length > 1 ? current.slice(0, -1) : current)), []);
  const send = useCallback((next: Intent) => {
    setIntent(next);
    const target: Route = next.kind === 'dj-load' ? 'dj' : next.kind === 'pads-sample' ? 'pads' : 'pairing';
    setStack(current => (current[current.length - 1] === target ? current : ['home', target]));
  }, []);
  const consume = useCallback(() => setIntent(null), []);
  const value = useMemo(() => ({ route: stack[stack.length - 1], stack, go, back, intent, send, consume }), [stack, go, back, intent, send, consume]);
  return <RouterContext.Provider value={value}>{children}</RouterContext.Provider>;
}

export function useRouter(): RouterValue {
  const value = useContext(RouterContext);
  if (!value) throw new Error('useRouter fora do RouterProvider');
  return value;
}
