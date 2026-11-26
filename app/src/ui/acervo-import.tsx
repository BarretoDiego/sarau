import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { DEFAULT_IMPORT_PACK, IMPORT_KINDS, IMPORT_LICENSES, trackMetaParts, type ImportForm } from '../library/browser-model';
import { sendToAcervo } from '../library/device-files';
import { useLibrary } from '../library/provider';
import type { LibraryTrack } from '../library/types';
import { usePalette } from '../vendor/vitrola/primitives';
import { ActionButton, BackHeader, Chip, ChipRow, StatusBlock } from './library/parts';

/**
 * "Enviar ao Acervo": manda um arquivo deste aparelho para o homelab (`POST /v1/imports`), com
 * pack, tipo e licença. Depois do envio o homelab analisa BPM e tom e o som aparece no Acervo.
 */
export function AcervoImport({ track, onBack, onDone }: { track: LibraryTrack; onBack: () => void; onDone: (packId?: string) => void }) {
  const library = useLibrary();
  const theme = usePalette();
  const [form, setForm] = useState<ImportForm>({ pack: track.recording ? 'Gravações do Sarau' : DEFAULT_IMPORT_PACK, license: 'personal', kind: 'auto' });
  const [progress, setProgress] = useState<number | null>(null);
  const [result, setResult] = useState<{ ok: boolean; message: string; packId?: string } | null>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  const server = library.server;
  if (!server || !library.canImport) {
    return (
      <View style={styles.root}>
        <BackHeader title="Enviar ao Acervo" onBack={onBack} backLabel="Voltar a Neste aparelho" />
        <StatusBlock icon="lock" title="Envio indisponível" message={server
          ? 'Este aparelho está pareado como amigo. Só aparelhos do dono do Acervo enviam sons.'
          : 'Pareie o Acervo do homelab para enviar sons deste aparelho.'} />
      </View>
    );
  }

  const send = () => {
    const controller = new AbortController();
    abort.current = controller;
    setResult(null);
    setProgress(0);
    sendToAcervo({ baseUrl: server.baseUrl, token: server.token }, track, form, setProgress, controller.signal)
      .then(outcome => setResult(outcome), (error: unknown) => setResult({
        ok: false, message: controller.signal.aborted ? 'Envio cancelado.' : error instanceof Error ? error.message : 'O envio falhou.',
      }))
      .finally(() => {
        setProgress(null);
        if (abort.current === controller) abort.current = null;
      });
  };
  const sending = progress !== null;
  const field = [styles.input, { color: theme.ink, borderColor: theme.border, backgroundColor: theme.elevated }];

  return (
    <View style={styles.root}>
      <BackHeader title="Enviar ao Acervo" detail={[track.title, ...trackMetaParts(track)].join(' · ')} onBack={onBack} backLabel="Voltar a Neste aparelho" />
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.body}>
        {result ? (
          <StatusBlock icon={result.ok ? 'check' : 'warning'} title={result.ok ? 'Enviado' : 'Não enviado'} message={result.message}>
            {result.ok ? <ActionButton label="Ver no Acervo" icon="library" primary onPress={() => onDone(result.packId)} />
              : <ActionButton label="Tentar de novo" icon="refresh" primary onPress={send} />}
            <ActionButton label="Voltar" onPress={onBack} />
          </StatusBlock>
        ) : (
          <>
            <Text style={[styles.label, { color: theme.ink }]} nativeID="pack-label">Pack</Text>
            <TextInput value={form.pack} onChangeText={pack => setForm(current => ({ ...current, pack }))} style={field}
              accessibilityLabel="Nome do pack no Acervo" placeholder={DEFAULT_IMPORT_PACK} placeholderTextColor={theme.muted}
              editable={!sending} maxLength={120} />
            <Text style={[styles.hint, { color: theme.muted }]}>Sons com o mesmo nome de pack ficam juntos.</Text>

            <Text style={[styles.label, { color: theme.ink }]}>Tipo</Text>
            <ChipRow label="Tipo do som">
              {IMPORT_KINDS.map(kind => <Chip key={kind.id} role="radio" label={kind.label} selected={form.kind === kind.id}
                onPress={() => setForm(current => ({ ...current, kind: kind.id }))} />)}
            </ChipRow>

            <Text style={[styles.label, { color: theme.ink }]}>Licença</Text>
            <ChipRow label="Licença do som">
              {IMPORT_LICENSES.map(license => <Chip key={license.id} role="radio" label={license.label} selected={form.license === license.id}
                onPress={() => setForm(current => ({ ...current, license: license.id }))} />)}
            </ChipRow>
            {form.license === 'cc-by' ? (
              <>
                <Text style={[styles.label, { color: theme.ink }]}>Atribuição</Text>
                <TextInput value={form.attribution ?? ''} onChangeText={attribution => setForm(current => ({ ...current, attribution }))}
                  style={field} accessibilityLabel="Atribuição exigida pela licença CC BY" placeholder="Quem fez o som"
                  placeholderTextColor={theme.muted} editable={!sending} maxLength={400} />
              </>
            ) : null}

            <View style={styles.actions}>
              {sending ? (
                <View style={styles.progress} accessible accessibilityRole="progressbar" accessibilityLabel="Enviando ao Acervo"
                  accessibilityValue={{ min: 0, max: 100, now: Math.round((progress ?? 0) * 100) }}>
                  <ActivityIndicator color={theme.accent} />
                  <Text style={[styles.hint, { color: theme.ink }]}>Enviando… {Math.round((progress ?? 0) * 100)}%</Text>
                  <ActionButton label="Cancelar" onPress={() => abort.current?.abort()} />
                </View>
              ) : (
                <ActionButton label="Enviar ao Acervo" icon="server" primary onPress={send}
                  disabled={form.license === 'cc-by' && !form.attribution?.trim()} />
              )}
            </View>
          </>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, minHeight: 0 },
  body: { padding: 12, gap: 6 },
  label: { fontSize: 15, fontWeight: '700', marginTop: 10, paddingHorizontal: 0 },
  hint: { fontSize: 13 },
  input: { minHeight: 44, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 12, fontSize: 16 },
  actions: { marginTop: 16, alignItems: 'flex-start' },
  progress: { flexDirection: 'row', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
});
