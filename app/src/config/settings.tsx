import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import * as SecureStore from 'expo-secure-store';
import { useEngine } from '../engine';
import type { CueRouting } from '../engine/types';
import type { VelocityMode } from '../modes/pads/pad-math';
import { DEFAULT_TEMPO, normalizeTempo } from './tempo';

export type SarauSettings = {
  /** Faixa do fader de pitch (±8 %, ±16 %, ±50 %). */
  pitchRange: 0.08 | 0.16 | 0.5;
  djSliderHaptics: boolean;
  djSliderSnap: boolean;
  cueRouting: CueRouting;
  velocityMode: VelocityMode;
  /** Curva da velocidade por posição (pads.md §2.4): <1 mais sensível. */
  velocityCurve: number;
  /** Pads do lado esquerdo no celular em paisagem (canhoto). */
  padsOnLeft: boolean;
  padHaptics: boolean;
  /** Andamento comum a Pads, Instrumentos, Estúdio e Código (o DJ é independente). */
  tempo: number;
};

const DEFAULTS: SarauSettings = {
  pitchRange: 0.08,
  djSliderHaptics: true,
  djSliderSnap: false,
  cueRouting: 'masterOnly',
  velocityMode: 'position',
  velocityCurve: 1,
  padsOnLeft: true,
  padHaptics: true,
  tempo: DEFAULT_TEMPO,
};
const KEY = 'sarau.settings.v1';
type SettingsPatch = Partial<Omit<SarauSettings, 'cueRouting'>>;
type CueOutput = { routing: CueRouting | null; busy: boolean; error?: string };
const INITIAL_OUTPUT: CueOutput = { routing: null, busy: true };
const SettingsContext = createContext<{
  settings: SarauSettings;
  update: (patch: SettingsPatch) => void;
  cueOutput: CueOutput;
  selectCueRouting: (route: CueRouting) => void;
}>({ settings: DEFAULTS, update: () => {}, cueOutput: INITIAL_OUTPUT, selectCueRouting: () => {} });

export function SettingsProvider({ children }: { children: ReactNode }) {
  const engine = useEngine();
  const [preferences, setPreferences] = useState(DEFAULTS);
  const [cueOutput, setCueOutput] = useState(INITIAL_OUTPUT);
  const stored = useRef(DEFAULTS);
  const earlyEdits = useRef<SettingsPatch>({});
  const loaded = useRef(false);
  const cueBusy = useRef(true);
  const request = useRef(0);
  const writes = useRef(Promise.resolve());

  const pendingWrite = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const write = useCallback((next: SarauSettings) => {
    writes.current = writes.current.then(() => SecureStore.setItemAsync(KEY, JSON.stringify(next))).catch(() => {});
  }, []);
  // Arrastar o andamento muda o valor muitas vezes por segundo: grava só o último.
  const persist = useCallback((next: SarauSettings) => {
    clearTimeout(pendingWrite.current);
    pendingWrite.current = setTimeout(() => {
      pendingWrite.current = undefined;
      write(next);
    }, 250);
  }, [write]);
  useEffect(() => () => {
    if (pendingWrite.current === undefined) return;
    clearTimeout(pendingWrite.current);
    write(stored.current);
  }, [write]);

  const applyCueRouting = useCallback(async (route: CueRouting, restore = false) => {
    const id = ++request.current;
    cueBusy.current = true;
    setCueOutput(current => ({ routing: current.routing, busy: true }));
    const result = await engine.setCueRouting(route);
    if (id !== request.current) return;
    if (result.applied && !restore) {
      stored.current = { ...stored.current, cueRouting: route };
      persist(stored.current);
    }
    const error = result.applied ? undefined : result.routing === null
      ? 'Saída de áudio indisponível. Confira a conexão da interface ou reabra o Sarau.'
      : restore ? 'A saída salva não está disponível neste aparelho. O Sarau manteve a saída indicada abaixo.'
      : route === 'fourChannel' ? 'O dispositivo não aceitou quatro canais. Conecte uma interface compatível e tente de novo.'
      : 'O dispositivo não aceitou essa saída. Confira a conexão e tente de novo.';
    cueBusy.current = false;
    setCueOutput({ routing: result.routing, busy: false, error });
  }, [engine, persist]);

  useEffect(() => {
    let live = true;
    void SecureStore.getItemAsync(KEY).catch(() => null).then(raw => {
      if (!live) return;
      let saved: Partial<SarauSettings> = {};
      try {
        const parsed: unknown = raw ? JSON.parse(raw) : null;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) saved = parsed;
      } catch { /* Usa os ajustes padrão. */ }
      const cueRouting = saved.cueRouting === 'splitMono' || saved.cueRouting === 'fourChannel' ? saved.cueRouting : DEFAULTS.cueRouting;
      stored.current = {
        ...DEFAULTS,
        ...saved,
        djSliderHaptics: typeof saved.djSliderHaptics === 'boolean' ? saved.djSliderHaptics : DEFAULTS.djSliderHaptics,
        djSliderSnap: typeof saved.djSliderSnap === 'boolean' ? saved.djSliderSnap : DEFAULTS.djSliderSnap,
        tempo: normalizeTempo(saved.tempo),
        ...earlyEdits.current,
        cueRouting,
      };
      setPreferences(stored.current);
      loaded.current = true;
      if (Object.keys(earlyEdits.current).length > 0) {
        earlyEdits.current = {};
        persist(stored.current);
      }
      void applyCueRouting(cueRouting, true);
    });
    return () => {
      live = false;
      request.current++;
      cueBusy.current = true;
    };
  }, [applyCueRouting, persist]);

  const value = useMemo(() => ({
    settings: { ...preferences, cueRouting: cueOutput.routing ?? DEFAULTS.cueRouting },
    cueOutput,
    update: (patch: SettingsPatch) => {
      if (patch.tempo !== undefined) patch = { ...patch, tempo: normalizeTempo(patch.tempo, stored.current.tempo) };
      stored.current = { ...stored.current, ...patch };
      setPreferences(stored.current);
      if (loaded.current) persist(stored.current);
      else earlyEdits.current = { ...earlyEdits.current, ...patch };
    },
    selectCueRouting: (route: CueRouting) => {
      if (cueBusy.current || cueOutput.routing === route && stored.current.cueRouting === route) return;
      void applyCueRouting(route);
    },
  }), [preferences, cueOutput, applyCueRouting, persist]);
  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>;
}

export const useSettings = () => useContext(SettingsContext);

/**
 * Andamento comum (Pads, Instrumentos, Estúdio, Código), persistido nos Ajustes.
 * `setTempo` limita a 30–300 BPM e arredonda para 0,1.
 */
export function useSharedTempo(): [number, (bpm: number) => void] {
  const { settings, update } = useSettings();
  const setTempo = useCallback((bpm: number) => update({ tempo: bpm }), [update]);
  return [settings.tempo, setTempo];
}
