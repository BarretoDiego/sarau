/**
 * Fronteira entre a UI do Sarau e o motor de áudio (Rust, `apps/sarau/engine`).
 *
 * A UI conversa SOMENTE com `SarauEngine`. Hoje existem duas implementações:
 * - `DemoEngine` (`demo-engine.ts`): simulação em TypeScript puro, sem áudio;
 * - o módulo nativo (Expo Module sobre o motor Rust), que chega numa etapa posterior
 *   e é resolvido por `engine/index.ts` quando estiver presente.
 *
 * Os comandos espelham o conjunto de comandos do motor (fila lock-free UI → áudio).
 * Todos são "fire and forget": o estado observável volta pelo `subscribe` (~60 Hz).
 */

/** Índice de deck. O motor reserva 4 decks; a UI de F1 usa 0 (A) e 1 (B). */
export type DeckIndex = 0 | 1 | 2 | 3;
/** Índice de hot cue (8 por deck). */
export type HotCueIndex = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
/** Bancos de pads A–H (0..7) e pads 0..15 (o pad 0 é o "1" da MPC, no canto inferior esquerdo). */
export type PadBank = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
export type PadIndex = number;

export type CrossfaderCurve = 'smooth' | 'linear' | 'scratch';
export type CueRouting = 'masterOnly' | 'splitMono' | 'fourChannel';
export type CueRoutingResult = { applied: boolean; routing: CueRouting | null };
/** Divisão do note repeat em fração de compasso 4/4 ("1/16" = semicolcheia; "T" = tercina). */
export type NoteRepeatDivision = '1/4' | '1/8' | '1/8T' | '1/16' | '1/16T' | '1/32' | '1/32T';

/**
 * O que carregar num deck ou pad. O motor decodifica e faz cache; a UI só descreve a origem.
 * `headers` existe para servidores que aceitam token em cabeçalho; nunca registre a URL crua em log
 * (use `redactUrl` de `library/opensubsonic.ts`), porque URLs OpenSubsonic carregam credencial na query.
 */
export type TrackSource =
  | {
      kind: 'url';
      /** URL do arquivo ORIGINAL (FLAC/ALAC/WAV) — o motor precisa do lossless para stretch/keylock. */
      url: string;
      headers?: Record<string, string>;
      /** Identificador estável para cache local (ex.: `vitrola:<songId>`), sem credenciais. */
      cacheKey: string;
      meta: TrackMeta;
    }
  | { kind: 'file'; path: string; meta: TrackMeta }
  /** Faixa sintética do modo demonstração (sem áudio). */
  | { kind: 'demo'; id: string; meta: TrackMeta };

export type TrackMeta = {
  title: string;
  artist?: string;
  album?: string;
  durationSecs?: number;
  /** Análise vinda do servidor (Acervo / `ssa-analysis`); o motor pode refinar. */
  bpm?: number;
  key?: string;
  /** Semente para a paleta da capa (mesma de `deriveArtworkPalette`). */
  coverSeed?: string;
  coverUrl?: string;
};

/** Região de um sample (em segundos) para pads e chops. */
export type SampleRegion = { startSecs: number; endSecs: number };

export type LoopState = { active: boolean; startSecs: number; endSecs: number; beats: number } | null;

/** Picos de 3 bandas para a waveform colorida (graves/médios/agudos), normalizados 0..1. */
export type BandPeaks = {
  /** Resolução em picos por segundo de áudio. */
  rate: number;
  low: Float32Array;
  mid: Float32Array;
  high: Float32Array;
};

export type DeckSnapshot = {
  loaded: boolean;
  title: string;
  artist?: string;
  coverSeed?: string;
  coverUrl?: string;
  /** Status da escolha para este deck enquanto a faixa atual permanece disponível. */
  loadStatus?: 'loading' | 'failed';
  positionSecs: number;
  durationSecs: number;
  playing: boolean;
  /** BPM analisado da faixa. */
  bpm: number;
  /** BPM efetivo = bpm × tempoRatio. */
  effectiveBpm: number;
  /** Tom em notação Camelot (ex.: "8A"). */
  key: string;
  tempoRatio: number;
  keylock: boolean;
  loop: LoopState;
  /** Posição de cada hot cue em segundos, ou null. Sempre 8 entradas. */
  hotCues: (number | null)[];
  /** Nível do canal pós-fader, 0..1 (pico). */
  vu: number;
  /** Picos da faixa, quando a análise terminou. */
  peaks?: BandPeaks;
  /** Pré-escuta (PFL / cue no fone) ligada. */
  pfl: boolean;
};

export type EngineSnapshot = {
  decks: DeckSnapshot[];
  masterVu: number;
  cueVu: number;
  crossfader: number;
  /** Underruns acumulados do callback de áudio. */
  xruns: number;
};

export type EngineListener = (snapshot: EngineSnapshot) => void;

export type PadTriggerEvent = { bank: PadBank; pad: PadIndex; velocity: number; atMs: number };

export interface SarauEngine {
  /** "native" quando o módulo do motor Rust está presente; "demo" na simulação. */
  readonly kind: 'native' | 'demo';

  // Decks
  loadTrack(deck: DeckIndex, source: TrackSource): void;
  play(deck: DeckIndex): void;
  pause(deck: DeckIndex): void;
  /** CUE estilo CDJ: parado → grava o ponto; tocando → volta ao ponto e pausa. */
  cue(deck: DeckIndex): void;
  seek(deck: DeckIndex, secs: number): void;
  /** Razão de tempo (1 = original). A UI limita a ±8/16/50 %. */
  setTempo(deck: DeckIndex, ratio: number): void;
  setKeylock(deck: DeckIndex, on: boolean): void;
  /** Jog (borda do prato): nudge de pitch temporário. `velocity` em rotações/s relativas (−1..1). */
  jog(deck: DeckIndex, velocity: number): void;
  scratchStart(deck: DeckIndex): void;
  /** Deslocamento do prato desde o último movimento, em segundos de áudio (pode ser negativo). */
  scratchMove(deck: DeckIndex, deltaSecs: number): void;
  scratchEnd(deck: DeckIndex): void;
  setHotCue(deck: DeckIndex, index: HotCueIndex): void;
  jumpHotCue(deck: DeckIndex, index: HotCueIndex): void;
  clearHotCue(deck: DeckIndex, index: HotCueIndex): void;
  loopBeats(deck: DeckIndex, beats: number): void;
  loopExit(deck: DeckIndex): void;
  beatJump(deck: DeckIndex, beats: number): void;
  sync(deck: DeckIndex): void;

  // Mixer
  /** Trim em dB (−12..+12). */
  setTrim(deck: DeckIndex, db: number): void;
  /** EQ em ganho linear 0..2 (1 = neutro; 0 = kill). */
  setEq(deck: DeckIndex, low: number, mid: number, high: number): void;
  /** Filtro de um knob: −1 passa-baixa total, 0 desligado, +1 passa-alta total. */
  setFilter(deck: DeckIndex, value: number): void;
  /** Fader de canal 0..1. */
  setFader(deck: DeckIndex, value: number): void;
  setPfl(deck: DeckIndex, on: boolean): void;
  /** −1 = só A (lado esquerdo), +1 = só B. */
  setCrossfader(value: number): void;
  setCrossfaderCurve(curve: CrossfaderCurve): void;
  /** Mistura do fone: 0 = só cue, 1 = só master. */
  setCueMix(value: number): void;
  setCueVolume(value: number): void;
  setMasterVolume(value: number): void;
  /** Confirms the effective route, or reports a stopped output as null. */
  setCueRouting(routing: CueRouting): Promise<CueRoutingResult>;

  // Pads
  /** Reports whether the sample reached its pad slot, after any download and decode. */
  loadPad(bank: PadBank, pad: PadIndex, source: TrackSource, region: SampleRegion | null, onComplete?: (loaded: boolean) => void): void;
  /** `velocity` 1..127 (MIDI). */
  triggerPad(bank: PadBank, pad: PadIndex, velocity: number): void;
  releasePad(bank: PadBank, pad: PadIndex): void;
  setNoteRepeat(bank: PadBank, pad: PadIndex, division: NoteRepeatDivision | null, swing: number): void;
  setBpm(bpm: number): void;

  /** Recebe snapshots ~60 Hz. Devolve a função para cancelar. */
  subscribe(listener: EngineListener): () => void;
  /** Último snapshot (para render inicial sem esperar o próximo quadro). */
  getSnapshot(): EngineSnapshot;
  dispose(): void;
}
