import { File } from 'expo-file-system';
import { isAvailableAsync, shareAsync } from 'expo-sharing';
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { Alert, Platform } from 'react-native';
import { useEngine } from '../engine';
import type { RecordingState } from '../engine/types';
import { ControlButton } from './controls';

const RECORD_RED = '#d92d3a';

/** `mm:ss` (ou `h:mm:ss`) do tempo gravado. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(h > 0 ? 2 : 1, '0');
  return `${h > 0 ? `${h}:` : ''}${mm}:${String(s).padStart(2, '0')}`;
}

function useRecording(): RecordingState {
  const engine = useEngine();
  return useSyncExternalStore(
    listener => engine.subscribeRecording(() => listener()),
    () => engine.getRecording(),
    () => engine.getRecording(),
  );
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

/**
 * Gravação do master: inicia/para e, ao parar, oferece compartilhar. Usado pelo botão Gravar dos
 * modos e pela tomada dos Instrumentos (que grava o MIDI e o áudio juntos).
 */
export function useMasterRecorder(label: string) {
  const engine = useEngine();
  const recording = useRecording();
  const [busy, setBusy] = useState(false);

  const start = useCallback(async () => {
    if (engine.getRecording()) return;
    try { await engine.startRecording(label); } catch (error) {
      Alert.alert('Não foi possível gravar', error instanceof Error ? error.message : 'Tente novamente.');
    }
  }, [engine, label]);

  const stop = useCallback(async () => {
    if (!engine.getRecording()) return;
    try {
      const result = await engine.stopRecording();
      Alert.alert('Gravação salva', `${formatElapsed(result.durationSecs * 1000)} gravados. O arquivo fica em Ajustes → Gravações.`, [
        { text: 'OK', style: 'cancel' },
        { text: 'Compartilhar', onPress: () => { void shareRecording(result.path).catch(() => {}); } },
      ]);
    } catch (error) {
      Alert.alert('Não foi possível salvar a gravação', error instanceof Error ? error.message : 'Tente novamente.');
    }
  }, [engine]);

  const toggle = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try { await (engine.getRecording() ? stop() : start()); } finally { setBusy(false); }
  }, [busy, engine, start, stop]);

  return { recording, busy, start, stop, toggle };
}

/**
 * Botão Gravar dos modos: grava o master do Sarau (tudo o que sai no alto-falante ou na interface)
 * em WAV 24-bit. Um toque inicia; outro para e oferece compartilhar.
 */
export function RecordButton({ label, compact }: { label: string; compact?: boolean }) {
  const { recording, busy, toggle } = useMasterRecorder(label);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!recording) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [recording]);

  const elapsed = recording ? formatElapsed(now - recording.startedAt) : '';
  return (
    <ControlButton
      label={recording ? `Parar gravação, ${elapsed} gravados` : 'Gravar o que está tocando'}
      icon="record"
      text={recording ? elapsed : compact ? undefined : 'Gravar'}
      active={Boolean(recording)}
      color={recording ? RECORD_RED : undefined}
      disabled={busy}
      onPress={() => { void toggle(); }}
    />
  );
}
