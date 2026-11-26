import { Directory, File, Paths } from 'expo-file-system';
import { useCallback, useEffect, useState } from 'react';
import { Alert, StyleSheet, Text, View } from 'react-native';
import { useEngine } from '../engine';
import { usePalette } from '../vendor/vitrola/primitives';
import { ControlButton } from './controls';
import { formatElapsed, shareRecording } from './record-button';

type Recording = { name: string; uri: string; bytes: number; modified: number; mode: string; durationMs: number | null };

const MODE_LABELS: Record<string, string> = { dj: 'DJ', pads: 'Pads', instrumentos: 'Instrumentos', codigo: 'Código', estudio: 'Estúdio' };

/** `sarau-<modo>-<yyyyMMdd-HHmmss>.wav` → modo legível. */
function modeOf(name: string): string {
  const m = /^sarau-([a-z]+)-\d{8}-\d{6}\.wav$/.exec(name);
  return m ? MODE_LABELS[m[1]] ?? m[1] : 'Gravação';
}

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
      mode: modeOf(file.name), durationMs: wavDurationMs(file),
    }))
    .sort((a, b) => b.modified - a.modified);
}

const sizeText = (bytes: number) => bytes >= 1_048_576 ? `${(bytes / 1_048_576).toFixed(1).replace('.', ',')} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
const dateText = (ms: number) => ms ? new Date(ms).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : '';

/** Ajustes → Gravações: o que o botão Gravar salvou, para ouvir no app de arquivos, compartilhar ou apagar. */
export function RecordingsList() {
  const theme = usePalette();
  const engine = useEngine();
  const [items, setItems] = useState<Recording[]>([]);
  const refresh = useCallback(() => { try { setItems(listRecordings()); } catch { setItems([]); } }, []);

  useEffect(() => {
    refresh();
    // Uma gravação que termina enquanto Ajustes está aberto aparece na hora.
    return engine.subscribeRecording(state => { if (!state) refresh(); });
  }, [engine, refresh]);

  if (engine.kind !== 'native') {
    return <Text style={[styles.note, { color: theme.muted }]}>Na demonstração não há áudio para gravar.</Text>;
  }
  if (items.length === 0) {
    return <Text style={[styles.note, { color: theme.muted }]}>Nenhuma gravação ainda. Toque em Gravar em qualquer modo para salvar o que está tocando em WAV.</Text>;
  }
  return <View style={styles.list}>
    {items.map(item => (
      <View key={item.name} style={[styles.row, { borderColor: theme.border }]}>
        <View style={styles.text}>
          <Text style={[styles.title, { color: theme.ink }]} numberOfLines={1}>{item.mode} · {item.durationMs !== null ? formatElapsed(item.durationMs) : '—'}</Text>
          <Text style={[styles.meta, { color: theme.muted }]} numberOfLines={1}>{dateText(item.modified)} · {sizeText(item.bytes)} · WAV 24-bit</Text>
        </View>
        <ControlButton label={`Compartilhar gravação ${item.mode} de ${dateText(item.modified)}`} icon="link"
          onPress={() => { void shareRecording(item.uri).catch(() => Alert.alert('Não foi possível compartilhar', 'Tente novamente.')); }} />
        <ControlButton label={`Apagar gravação ${item.mode} de ${dateText(item.modified)}`} icon="trash"
          onPress={() => Alert.alert('Apagar gravação?', `${item.mode}, ${dateText(item.modified)}. Não dá para desfazer.`, [
            { text: 'Cancelar', style: 'cancel' },
            { text: 'Apagar', style: 'destructive', onPress: () => { try { new File(item.uri).delete(); } catch { /* já apagada */ } refresh(); } },
          ])} />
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
