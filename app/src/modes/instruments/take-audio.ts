/**
 * O áudio de uma tomada dos Instrumentos: a tomada grava o MIDI e, se nenhuma outra gravação do
 * master estiver em curso, também o master em WAV. A tomada só para a gravação que ela mesma
 * iniciou (pelo caminho); uma gravação do DJ ou de outro modo segue intacta e a tomada fica só MIDI.
 *
 * As operações são enfileiradas: parar logo depois de começar espera o início e então para, então
 * um toque duplo nunca deixa o áudio gravando sozinho.
 */
import type { RecordingEngineApi, RecordingResult } from '../../engine/types.ts';

export type TakeAudioStart =
  | { kind: 'recording'; path: string }
  /** Outra gravação do master já estava em curso: a tomada grava só o MIDI. */
  | { kind: 'midi-only' }
  | { kind: 'failed'; message: string };

type TakeRecorder = Pick<RecordingEngineApi, 'startRecording' | 'stopRecording' | 'getRecording'>;

export class TakeAudio {
  private owned: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private readonly engine: TakeRecorder;
  private readonly label: string;
  private readonly onBusy: (busy: boolean) => void;

  constructor(engine: TakeRecorder, label = 'instrumentos', onBusy: (busy: boolean) => void = () => {}) {
    this.engine = engine;
    this.label = label;
    this.onBusy = onBusy;
  }

  /** Início ou fim em andamento. */
  get busy(): boolean { return this.pending > 0; }

  /** Caminho da gravação que a tomada iniciou e ainda não parou. */
  get path(): string | null { return this.owned; }

  /** Começa o áudio da tomada, a menos que outra gravação já esteja em curso. */
  start(): Promise<TakeAudioStart> {
    return this.run(async (): Promise<TakeAudioStart> => {
      if (this.owned) return { kind: 'recording', path: this.owned };
      if (this.engine.getRecording()) return { kind: 'midi-only' };
      try {
        const { path } = await this.engine.startRecording(this.label);
        this.owned = path;
        return { kind: 'recording', path };
      } catch (error) {
        return { kind: 'failed', message: error instanceof Error ? error.message : 'Tente novamente.' };
      }
    });
  }

  /**
   * Para o áudio da tomada, se ela o iniciou e ele ainda estiver gravando (alguém pode tê-lo parado
   * pelo indicador de gravação). Devolve o arquivo salvo, ou null se não havia o que parar.
   */
  stop(): Promise<RecordingResult | null> {
    return this.run(async () => {
      const path = this.owned;
      this.owned = null;
      if (!path || this.engine.getRecording()?.path !== path) return null;
      return this.engine.stopRecording(path);
    });
  }

  private run<T>(task: () => Promise<T>): Promise<T> {
    if (this.pending++ === 0) this.onBusy(true);
    const result = this.queue.then(task);
    const done = () => { if (--this.pending === 0) this.onBusy(false); };
    this.queue = result.then(done, done);
    return result;
  }
}
