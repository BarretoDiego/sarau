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
  /** Título da faixa pedida enquanto carrega ou depois que falhou (o deck pode seguir com a anterior). */
  pendingTitle?: string;
  /** Motivo da falha, em pt-BR para a tela (ex.: "Formato não suportado"), quando `loadStatus` é `failed`. */
  loadError?: string;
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
  /** SYNC ligado: o deck segue o andamento de outro (desliga ao mexer no pitch). */
  synced?: boolean;
  /** A faixa tocou até o fim; PLAY recomeça do início. */
  ended?: boolean;
};

export type EngineSnapshot = {
  decks: DeckSnapshot[];
  masterVu: number;
  cueVu: number;
  crossfader: number;
  /** Underruns acumulados do callback de áudio. */
  xruns: number;
  /**
   * Prévia da biblioteca em curso (`previewPlay`), ou null. `loading` enquanto baixa/decodifica.
   * Opcional porque o adaptador nativo do módulo não a conhece; `useEngine()` sempre a preenche.
   */
  previewing?: PreviewState;
  /** Gravação do master em curso (`startRecording`), ou null. Preenchido por `useEngine()`. */
  recording?: RecordingState;
};

/** Gravação do master em curso: `label` é o modo que a iniciou (`dj`, `pads`, `instrumentos`…). */
export type RecordingState = { startedAt: number; path: string; label: string } | null;
/**
 * Arquivo finalizado. `overruns` = quadros perdidos porque o disco não acompanhou (0 normalmente);
 * `limitReached` = parou no limite de 4 GiB do WAV.
 */
export type RecordingResult = { path: string; durationSecs: number; bytes: number; overruns: number; limitReached: boolean };
/**
 * Uma gravação que terminou sem `stopRecording`: o app foi para o segundo plano (o módulo nativo
 * finaliza o WAV), o arquivo chegou ao limite, a escrita falhou ou o motor fechou a gravação.
 */
export type RecordingEnded =
  | { reason: 'background' | 'limit' | 'engine'; label: string; result: RecordingResult }
  | { reason: 'failed'; label: string; path: string; durationSecs: number; message: string };

/** Gravação do master em WAV (`recordings/sarau-<label>-<yyyyMMdd-HHmmss-SSS>.wav` nos documentos do app). */
export interface RecordingEngineApi {
  /** `label` vira o `<mode>` do nome do arquivo (padrão "master"). Rejeita se já estiver gravando. */
  startRecording(label?: string): Promise<{ path: string }>;
  /**
   * Para a gravação em curso. Com `path`, só para se a gravação em curso for essa (quem iniciou
   * uma gravação não para a de outro); senão rejeita sem mexer em nada.
   */
  stopRecording(path?: string): Promise<RecordingResult>;
  getRecording(): RecordingState;
  subscribeRecording(listener: (state: RecordingState) => void): () => void;
  /**
   * Gravações que terminaram sozinhas (ver `RecordingEnded`), para avisar quem está usando o app.
   * Opcional porque `withInstrumentApi` monta o motor sem ele; `createNativeEngine` e a demo o têm.
   */
  subscribeRecordingEnded?(listener: (ended: RecordingEnded) => void): () => void;
}

/**
 * Nome do arquivo de uma gravação (hora local, com milissegundos: parar e gravar de novo no mesmo
 * segundo não reaproveita o nome; o motor também se recusa a sobrescrever um arquivo).
 */
export function recordingFileName(label: string, at: Date): string {
  const safe = label.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'master';
  const two = (n: number) => String(n).padStart(2, '0');
  const stamp = `${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}`;
  return `sarau-${safe}-${stamp}-${String(at.getMilliseconds()).padStart(3, '0')}.wav`;
}

/** Vozes de instrumento do motor (pads 128–143 bateria, 144+ melódicas; `docs/instrument-zones.md` §2). */
export type InstrumentVoiceId = 'piano' | 'nylon' | 'steel' | 'electric' | 'bass' | 'strings' | 'drums';

/** Uma zona de sample já baixada (caminho local), no formato do comando `loadInstrumentZones`. */
export type InstrumentZone = {
  path: string;
  lokey: number;
  hikey: number;
  rootKey: number;
  lovel: number;
  hivel: number;
  tuneCents: number;
  gainDb: number;
  /** Bateria: peça deduzida pelo servidor (fora da bateria, null). */
  piece?: DrumPiece | null;
  /** Round-robin: posição 1-based e tamanho do ciclo; faixa aleatória 0..1. */
  seqPosition?: number;
  seqLength?: number;
  randLo?: number;
  randHi?: number;
  /** Loop em frames do sample. */
  loopMode?: InstrumentLoopMode;
  loopStart?: number | null;
  loopEnd?: number | null;
};

export type DrumPiece = 'kick' | 'snare' | 'closedHat' | 'openHat' | 'floorTom' | 'rackTom' | 'clap' | 'crash' | 'ride' | 'other';
export type InstrumentLoopMode = 'no_loop' | 'one_shot' | 'loop_continuous' | 'loop_sustain';
/** Peças do app, na ordem dos pads 128 + índice. */
export const APP_DRUM_PIECES = ['kick', 'snare', 'closedHat', 'openHat', 'floorTom', 'rackTom', 'clap', 'crash'] as const satisfies readonly DrumPiece[];

export type { DrumPieceTweak, VoiceTweak } from './instrument-params.ts';
import type { VoiceTweak } from './instrument-params.ts';

export type PreviewOptions = { startSecs?: number; maxSecs?: number };
/** `key` identifica a origem (ver `previewKey`): cacheKey da URL, caminho do arquivo ou id demo. */
export type PreviewState = { key: string; loading: boolean } | null;

/** Chave estável de uma origem, sem credenciais (para comparar com `previewing.key`). */
export function previewKey(source: TrackSource): string {
  return source.kind === 'url' ? source.cacheKey : source.kind === 'file' ? source.path : `demo:${source.id}`;
}

/**
 * Instrumentos do Acervo e prévia da biblioteca. Separado de `SarauEngine` para que o adaptador
 * do módulo nativo continue válido; `useEngine()` devolve `AppEngine` (os dois).
 */
export interface InstrumentEngineApi {
  /**
   * Troca o timbre sintetizado de `voice` pelas zonas (arquivos locais). Resolve quando o motor
   * terminou de decodificar (`instrumentVoiceReady`) e rejeita em `instrumentVoiceFailed`.
   * Até lá o timbre anterior continua tocando.
   */
  loadInstrumentZones(voice: InstrumentVoiceId, zones: readonly InstrumentZone[]): Promise<{ zones: number }>;
  /** Volta `voice` ao timbre sintetizado do Sarau. */
  resetInstrumentVoice(voice: InstrumentVoiceId): void;
  /**
   * Volume, ataque e liberação da voz (e volume/afinação por peça na bateria). Vale para o timbre
   * atual; chame de novo depois de trocar de som. Ajuste neutro não envia nada ao motor.
   */
  setInstrumentVoiceParams(voice: InstrumentVoiceId, tweak: VoiceTweak): void;
  /** Ouve uma origem numa voz reservada (fora de decks e pads). Uma nova prévia corta a anterior. */
  previewPlay(source: TrackSource, options?: PreviewOptions): void;
  previewStop(): void;
  /** Avisa a cada mudança da prévia (mais barato que assinar o snapshot de 60 Hz). */
  subscribePreview(listener: (state: PreviewState) => void): () => void;
  getPreview(): PreviewState;
}

export type AppEngine = SarauEngine & InstrumentEngineApi & RecordingEngineApi;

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
  /**
   * SYNC com o deck mestre (o outro que toca, senão o outro carregado). `maxRange` (fração, ex. 0,08)
   * é a faixa de pitch de Ajustes: o motor recusa quando nem dobrando/meio tempo a razão cabe nela
   * (a UI explica com `planSync` antes de chamar).
   */
  sync(deck: DeckIndex, maxRange?: number): void;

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
