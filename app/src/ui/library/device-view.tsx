import { useCallback, useState } from 'react';
import { Alert, FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { trackKey } from '../../library/browser-model';
import { listDeviceTracks, pickDeviceAudio, removeDeviceTrack } from '../../library/device-files';
import { useLibrary } from '../../library/provider';
import type { LibraryTrack } from '../../library/types';
import { usePalette } from '../../vendor/vitrola/primitives';
import { AcervoImport } from '../acervo-import';
import { SarauIcon } from '../icons';
import type { useLibraryPreview } from './hooks';
import { ActionButton, libraryStyles, SectionHeader, StatusBlock, TrackRow, type PickTarget } from './parts';

type Preview = ReturnType<typeof useLibraryPreview>;

/** "Neste aparelho": escolhe arquivos de áudio do sistema, usa direto e, se quiser, envia ao Acervo. */
export function DeviceView({ targets, onPick, preview, onImported }: {
  targets: PickTarget[]; onPick: (track: LibraryTrack, targetId: string) => void; preview: Preview; onImported: (packId?: string) => void;
}) {
  const library = useLibrary();
  const theme = usePalette();
  const [tracks, setTracks] = useState<LibraryTrack[]>(listDeviceTracks);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [importing, setImporting] = useState<LibraryTrack | null>(null);

  const pick = useCallback(() => {
    setBusy(true);
    setNotice(null);
    pickDeviceAudio().then(outcome => {
      if (outcome.canceled) return;
      setTracks(listDeviceTracks());
      if (outcome.rejected.length) setNotice(`Não é áudio: ${outcome.rejected.join(', ')}.`);
      else if (outcome.added.length) setNotice(outcome.added.length === 1 ? 'Arquivo adicionado.' : `${outcome.added.length} arquivos adicionados.`);
    }, (error: unknown) => setNotice(error instanceof Error ? error.message : 'Não foi possível abrir os arquivos.'))
      .finally(() => setBusy(false));
  }, []);

  const remove = useCallback((track: LibraryTrack) => {
    Alert.alert('Remover do Sarau?', `“${track.title}” sai desta lista. O arquivo original continua onde estava.`, [
      { text: 'Cancelar', style: 'cancel' },
      { text: 'Remover', style: 'destructive', onPress: () => {
        if (preview.active === trackKey(track)) preview.stop();
        try { removeDeviceTrack(track); } catch { /* já removido */ }
        setTracks(listDeviceTracks());
      } },
    ]);
  }, [preview]);

  if (importing) {
    return <AcervoImport track={importing} onBack={() => setImporting(null)} onDone={packId => { setImporting(null); onImported(packId); }} />;
  }

  const canSend = library.canImport;
  const renderItem = ({ item }: { item: LibraryTrack }) => (
    <TrackRow track={item} targets={targets} onPick={onPick} preview={preview.statusOf(item)}
      onPreview={preview.available ? preview.toggle : undefined}
      extra={<View style={styles.extra}>
        {canSend ? <Pressable accessibilityRole="button" accessibilityLabel={`Enviar ao Acervo: ${item.title}`} onPress={() => { preview.stop(); setImporting(item); }}
          style={({ pressed }) => [styles.icon, { opacity: pressed ? 0.6 : 1 }]}>
          <SarauIcon name="server" size={18} color={theme.accent} />
        </Pressable> : null}
        <Pressable accessibilityRole="button" accessibilityLabel={`Remover da lista: ${item.title}`} onPress={() => remove(item)}
          style={({ pressed }) => [styles.icon, { opacity: pressed ? 0.6 : 1 }]}>
          <SarauIcon name="trash" size={18} color={theme.muted} />
        </Pressable>
      </View>} />
  );

  return (
    <View style={libraryStyles.fill}>
      <View style={[styles.intro, { borderBottomColor: theme.border }]}>
        <ActionButton label={busy ? 'Abrindo…' : 'Escolher arquivos de áudio'} icon="plus" primary onPress={pick} disabled={busy} />
        <Text style={[styles.hint, { color: theme.muted }]}>
          WAV, AIFF, FLAC, MP3, M4A ou OGG. O Sarau guarda uma cópia para usar de novo.
          {canSend ? ' Toque no servidor de uma linha para enviar o som ao Acervo.' : ''}
        </Text>
        {notice ? <Text accessibilityLiveRegion="polite" style={[styles.hint, { color: theme.ink }]}>{notice}</Text> : null}
      </View>
      <FlatList data={tracks} keyExtractor={trackKey} renderItem={renderItem} keyboardShouldPersistTaps="handled"
        ListHeaderComponent={tracks.length ? <SectionHeader title="Arquivos neste aparelho" detail={`${tracks.length} ${tracks.length === 1 ? 'arquivo' : 'arquivos'}`} /> : undefined}
        ListEmptyComponent={<StatusBlock icon="waveform" title="Nenhum arquivo ainda"
          message="Escolha um sample, loop ou faixa gravada no aparelho (Arquivos, Drive, Downloads…)." />} />
    </View>
  );
}

const styles = StyleSheet.create({
  intro: { gap: 8, padding: 12, borderBottomWidth: StyleSheet.hairlineWidth, alignItems: 'flex-start' },
  hint: { fontSize: 13, lineHeight: 18 },
  extra: { flexDirection: 'row' },
  icon: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
});
