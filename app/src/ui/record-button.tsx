import { File } from 'expo-file-system';
import { isAvailableAsync, shareAsync } from 'expo-sharing';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Platform, useWindowDimensions } from 'react-native';
import { useEngine } from '../engine';
import type { AppEngine, RecordingResult, RecordingState } from '../engine/types';
import { ControlButton } from './controls';
import { alertDialog, showDialog } from './dialog';
import { formatElapsed, recordButtonShowsLabel, recordingSavedMessage, spokenElapsed } from './recording-text';

export { formatElapsed } from './recording-text';

export const RECORD_RED = '#d92d3a';

/** Gravação do master em curso (re-renderiza quando começa ou termina). */
export function useMasterRecording(): RecordingState {
  const engine = useEngine();
  return useSyncExternalStore(
    listener => engine.subscribeRecording(() => listener()),
    () => engine.getRecording(),
    () => engine.getRecording(),
  );
}

/** Relógio da gravação: `now` anda a cada meio segundo só enquanto há gravação. */
export function useRecordingClock(recording: RecordingState): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!recording) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [recording]);
  return recording ? Math.max(0, now - recording.startedAt) : 0;
}

/** Abre o compartilhamento do Android/iOS para o WAV gravado. */
export async function shareRecording(path: string): Promise<boolean> {
  if (path.startsWith('demo://') || !await isAvailableAsync()) return false;
  const file = new File(path.startsWith('file://') ? path : `file://${path}`);
  await shareAsync(file.uri, {
    dialogTitle: 'Compartilhar gravação',
    ...(Platform.OS === 'android' ? { mimeType: 'audio/wav' } : { UTI: 'com.microsoft.waveform-audio' }),
  });
  return true;
}

/** Diálogo com o arquivo salvo (avisa trechos perdidos e o limite do WAV) e a opção de compartilhar. */
export function alertRecordingSaved(result: RecordingResult, title = 'Gravação salva', message = recordingSavedMessage(result)) {
  void showDialog({
    title, message,
    actions: [
      { label: 'Fechar', style: 'cancel' },
      { label: 'Compartilhar', style: 'primary', onPress: () => { void shareRecording(result.path).catch(() => {}); } },
    ],
  });
}

let stopInFlight: Promise<RecordingResult | null> | null = null;

/**
 * Para a gravação em curso e mostra o resultado. O botão Gravar e o indicador podem ser tocados
 * juntos: um segundo pedido recebe o mesmo resultado em vez de um erro.
 */
export function stopMasterRecording(engine: AppEngine): Promise<RecordingResult | null> {
  if (stopInFlight) return stopInFlight;
  if (!engine.getRecording()) return Promise.resolve(null);
  const run = (async () => {
    try {
      const result = await engine.stopRecording();
      alertRecordingSaved(result);
      return result;
    } catch (error) {
      void alertDialog('Não foi possível salvar a gravação', error instanceof Error ? error.message : 'Tente novamente.');
      return null;
    } finally {
      stopInFlight = null;
    }
  })();
  stopInFlight = run;
  return run;
}

/**
 * Gravação do master: inicia/para e, ao parar, oferece compartilhar. Usado pelo botão Gravar dos
 * modos e pelo indicador de gravação. `busy` impede um segundo toque enquanto o motor confirma.
 */
export function useMasterRecorder(label: string) {
  const engine = useEngine();
  const recording = useMasterRecording();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  const start = useCallback(async () => {
    if (engine.getRecording()) return;
    try { await engine.startRecording(label); } catch (error) {
      void alertDialog('Não foi possível gravar', error instanceof Error ? error.message : 'Tente novamente.');
    }
  }, [engine, label]);

  const stop = useCallback(async () => { await stopMasterRecording(engine); }, [engine]);

  const toggle = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try { await (engine.getRecording() ? stop() : start()); } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [engine, start, stop]);

  return { recording, busy, start, stop, toggle };
}

/**
 * Botão Gravar dos modos: grava o master do Sarau (tudo o que sai no alto-falante ou na interface)
 * em WAV 24-bit. Um toque inicia; outro para e oferece compartilhar. Enquanto grava, mostra o tempo
 * em vermelho — inclusive quando a gravação começou em outro modo (o master é um só).
 *
 * Apresentação igual em todos os modos (achado #13): o texto "Gravar" aparece sempre que a janela
 * tem espaço (`recordButtonShowsLabel`) e some só em janelas estreitas ou com fonte grande.
 * `compact` é aceito por compatibilidade e ignorado: a regra é uma só, decidida aqui.
 */
export function RecordButton({ label }: { label: string; /** @deprecated ignorado; ver `recordButtonShowsLabel`. */ compact?: boolean }) {
  const { recording, busy, toggle } = useMasterRecorder(label);
  const elapsedMs = useRecordingClock(recording);
  const elapsed = recording ? formatElapsed(elapsedMs) : '';
  const { width, fontScale } = useWindowDimensions();
  return (
    <ControlButton
      label={recording ? `Parar gravação, ${spokenElapsed(elapsedMs)} gravados` : 'Gravar o que está tocando'}
      icon="record"
      text={recording ? elapsed : recordButtonShowsLabel(width, fontScale) ? 'Gravar' : undefined}
      active={Boolean(recording)}
      color={recording ? RECORD_RED : undefined}
      disabled={busy}
      onPress={() => { void toggle(); }}
    />
  );
}
