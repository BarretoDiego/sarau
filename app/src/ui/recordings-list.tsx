import { Directory, File, Paths } from 'expo-file-system';
import { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useEngine } from '../engine';
import { previewKey, type PreviewState } from '../engine/types';
import { usePalette } from '../vendor/vitrola/primitives';
import { ControlButton } from './controls';
import { alertDialog, confirmDialog } from './dialog';
import { shareRecording, useMasterRecording } from './record-button';
import { formatElapsed, isRecordingFile, recordingModeOf, recordingPreview } from './recording-text';

type Recording = { name: string; uri: string; bytes: number; modified: number; mode: string; durationMs: number | null };

/** Duração de um WAV PCM pelo cabeçalho (byte rate) e tamanho do arquivo. */
function wavDurationMs(file: File): number | null {
  try {
    // Só o cabeçalho: gravações passam de dezenas de MB.
    const handle = file.open();
    let header: Uint8Array;
    try { header = handle.readBytesSync(44); } finally { handle.close(); }
    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
    const byteRate = view.getUint32(28, true);
    return byteRate > 0 ? Math.max(0, (file.size - 44) / byteRate * 1000) : null;
  } catch {
    return null;
  }
}

function listRecordings(): Recording[] {
  const dir = new Directory(Paths.document, 'recordings');
  if (!dir.exists) return [];
  return dir.list()
    .filter((entry): entry is File => entry instanceof File && entry.name.endsWith('.wav'))
    .map(file => ({
      name: file.name, uri: file.uri, bytes: file.size ?? 0, modified: file.modificationTime ?? 0,
      mode: recordingModeOf(file.name), durationMs: wavDurationMs(file),
    }))
    .sort((a, b) => b.modified - a.modified);
}

const sizeText = (bytes: number) => bytes >= 1_048_576 ? `${(bytes / 1_048_576).toFixed(1).replace('.', ',')} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
const dateText = (ms: number) => ms ? new Date(ms).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '';

type Listening = { name: string; key: string; started: boolean };

/**
 * Ouvir uma gravação dentro do app (achado #22) pela voz de prévia do motor (fora de decks e pads).
 * Parar, outra prévia ou o fim do arquivo voltam a linha para "Ouvir".
 */
function useRecordingPlayer() {
  const engine = useEngine();
  const [state, setState] = useState<{ name: string; loading: boolean } | null>(null);
  const mine = useRef<Listening | null>(null);

  useEffect(() => engine.subscribePreview((next: PreviewState) => {
    const current = mine.current;
    if (!current) return;
    if (next?.key === current.key) {
      current.started = true;
      setState({ name: current.name, loading: next.loading });
    } else if (current.started || next !== null) {
      mine.current = null;
      setState(null);
    }
  }), [engine]);

  const stop = useCallback(() => {
    if (!mine.current) return;
    mine.current = null;
    setState(null);
    engine.previewStop();
  }, [engine]);

  // Sair de Ajustes para a prévia.
  useEffect(() => () => { if (mine.current) engine.previewStop(); }, [engine]);

  const toggle = useCallback((item: Recording) => {
    if (mine.current?.name === item.name) return stop();
    const { source, options } = recordingPreview(item.uri, item.mode, item.durationMs);
    mine.current = { name: item.name, key: previewKey(source), started: false };
    setState({ name: item.name, loading: true });
    engine.previewPlay(source, options);
  }, [engine, stop]);

  return { playing: state, toggle, stop };
}

/** Ajustes → Gravações: o que o botão Gravar salvou, para ouvir aqui mesmo, compartilhar ou apagar. */
export function RecordingsList() {
  const theme = usePalette();
  const engine = useEngine();
  const active = useMasterRecording();
  const [items, setItems] = useState<Recording[]>([]);
  const refresh = useCallback(() => { try { setItems(listRecordings()); } catch { setItems([]); } }, []);
  const player = useRecordingPlayer();

  const remove = async (item: Recording) => {
    const confirmed = await confirmDialog({
      title: 'Apagar gravação?',
      message: `${item.mode}, ${dateText(item.modified)}. Não dá para desfazer.`,
      confirmLabel: 'Apagar', destructive: true,
    });
    if (!confirmed) return;
    if (player.playing?.name === item.name) player.stop();
    try { new File(item.uri).delete(); } catch { /* já apagada */ }
    refresh();
  };

  // Uma gravação que começa ou termina enquanto Ajustes está aberto aparece na hora.
  useEffect(() => { refresh(); }, [active, refresh]);

  if (engine.kind !== 'native') {
    return <Text style={[styles.note, { color: theme.muted }]}>Na demonstração não há áudio para gravar.</Text>;
  }
  if (items.length === 0) {
    return <Text style={[styles.note, { color: theme.muted }]}>Nenhuma gravação ainda. Toque em Gravar em qualquer modo para salvar o que está tocando em WAV.</Text>;
  }
  return <View style={styles.list}>
    {items.map(item => isRecordingFile(item.uri, active?.path) ? (
      // O arquivo em gravação fica travado (sem compartilhar nem apagar) até a gravação terminar.
      <View key={item.name} style={[styles.row, { borderColor: theme.border }]} accessible
        accessibilityLabel={`${item.mode}, gravando agora. Pare a gravação para compartilhar ou apagar.`}>
        <View style={styles.text}>
          <Text style={[styles.title, { color: theme.ink }]} numberOfLines={1}>{item.mode} · Gravando…</Text>
          <Text style={[styles.meta, { color: theme.muted }]} numberOfLines={1}>Pare a gravação para compartilhar ou apagar</Text>
        </View>
      </View>
    ) : (
      <View key={item.name} style={[styles.row, { borderColor: theme.border }]}>
        <ControlButton label={player.playing?.name === item.name ? `Parar gravação ${item.mode} de ${dateText(item.modified)}` : `Ouvir gravação ${item.mode} de ${dateText(item.modified)}`}
          icon={player.playing?.name === item.name ? 'pause' : 'play'} active={player.playing?.name === item.name}
          onPress={() => player.toggle(item)} />
        <View style={styles.text}>
          <Text style={[styles.title, { color: theme.ink }]} numberOfLines={1}>{item.mode} · {item.durationMs !== null ? formatElapsed(item.durationMs) : '—'}</Text>
          <Text style={[styles.meta, { color: theme.muted }]} numberOfLines={1}>
            {player.playing?.name === item.name ? (player.playing.loading ? 'Abrindo…' : 'Tocando') : `${dateText(item.modified)} · ${sizeText(item.bytes)} · WAV 24-bit`}
          </Text>
        </View>
        <ControlButton label={`Compartilhar gravação ${item.mode} de ${dateText(item.modified)}`} icon="share"
          onPress={() => { void shareRecording(item.uri).catch(() => alertDialog('Não foi possível compartilhar', 'Tente novamente.')); }} />
        <ControlButton label={`Apagar gravação ${item.mode} de ${dateText(item.modified)}`} icon="trash"
          onPress={() => { void remove(item); }} />
      </View>
    ))}
  </View>;
}

const styles = StyleSheet.create({
  list: { gap: 2 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 56, borderBottomWidth: StyleSheet.hairlineWidth },
  text: { flex: 1, minWidth: 0 },
  title: { fontSize: 15, fontWeight: '700' },
  meta: { fontSize: 12, marginTop: 2 },
  note: { fontSize: 13, lineHeight: 19 },
});
