import type { ReactNode } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { APP_FLAVOR, APP_VERSION } from '../config/env';
import { useSettings } from '../config/settings';
import { useEngine } from '../engine';
import { useLibrary } from '../library/provider';
import { DjSliderSettings } from '../modes/dj/dj-slider-settings';
import { useRouter } from '../nav/router';
import { Segmented } from '../ui/controls';
import { usePaletteFor } from '../ui/cover';
import { RecordingsList } from '../ui/recordings-list';
import { Screen, TopBar } from '../ui/screen';
import { SettingToggle } from '../ui/setting-toggle';
import { Action, usePalette } from '../vendor/vitrola/primitives';
import { ThemePicker } from '../vendor/vitrola/theme';

export function SettingsScreen() {
  const theme = usePalette();
  const insets = useSafeAreaInsets();
  const { settings, update, cueOutput, selectCueRouting } = useSettings();
  const library = useLibrary();
  const engine = useEngine();
  const { go } = useRouter();
  const palette = usePaletteFor('sarau-ajustes');
  return (
    <Screen palette={palette}>
      <TopBar title="Ajustes" />
      <ScrollView contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 24, paddingLeft: insets.left + 16, paddingRight: insets.right + 16 }]}>
        <Group title="Conexões">
          <Row label="Vitrola" value={library.demo ? 'Demonstração' : !library.ready ? 'Carregando…' : library.vitrola?.name ?? 'Não pareado'} />
          <Row label="Servidor Sarau (Acervo)" value={library.demo ? 'Demonstração' : !library.ready ? 'Carregando…' : library.server?.name ?? 'Não pareado'} />
          {library.demo ? null : <Action label="Parear ou gerenciar" icon="cloud" onPress={() => go('pairing')} />}
        </Group>
        <Group title="Gravações">
          <RecordingsList />
        </Group>
        <Group title="Aparência">
          <ThemePicker />
        </Group>
        <Group title="DJ">
          <Text style={[styles.label, { color: theme.ink }]}>Faixa do pitch</Text>
          <Segmented label="Faixa do pitch" value={String(settings.pitchRange)} onChange={v => update({ pitchRange: Number(v) as 0.08 | 0.16 | 0.5 })}
            options={[{ id: '0.08', label: '±8 %' }, { id: '0.16', label: '±16 %' }, { id: '0.5', label: '±50 %' }]} />
          <DjSliderSettings />
          <Text style={[styles.label, { color: theme.ink }]}>Saída de pré-escuta (fone)</Text>
          <Segmented label="Saída de pré-escuta (fone)" value={cueOutput.routing} onChange={selectCueRouting} disabled={cueOutput.busy}
            options={[{ id: 'masterOnly', label: 'Só master' }, { id: 'splitMono', label: 'Divisão mono' }, { id: 'fourChannel', label: '4 canais' }]} />
          {cueOutput.busy || cueOutput.error ? (
            <Text accessibilityLiveRegion="polite" style={[styles.note, { color: cueOutput.busy ? theme.muted : theme.danger }]}>
              {cueOutput.busy ? 'Verificando saída de áudio…' : cueOutput.error}
            </Text>
          ) : null}
          <Text style={[styles.note, { color: theme.muted }]}>A pré-escuta (PFL) toca no fone. Divisão mono: master num lado do fone e pré-escuta no outro (cabo em Y). 4 canais exige interface de áudio.</Text>
        </Group>
        <Group title="Pads">
          <Text style={[styles.label, { color: theme.ink }]}>Velocidade</Text>
          <Segmented label="Velocidade dos pads" value={settings.velocityMode} onChange={v => update({ velocityMode: v })}
            options={[{ id: 'position', label: 'Posição no pad' }, { id: 'fixed', label: 'Fixa (nível máximo)' }]} />
          {settings.velocityMode === 'position' ? (
            <Segmented label="Sensibilidade" value={String(settings.velocityCurve)} onChange={v => update({ velocityCurve: Number(v) })}
              options={[{ id: '0.6', label: 'Leve' }, { id: '1', label: 'Normal' }, { id: '1.6', label: 'Firme' }]} />
          ) : null}
          <SettingToggle label="Pads à esquerda no celular deitado" value={settings.padsOnLeft} onChange={v => update({ padsOnLeft: v })} />
          <SettingToggle label="Vibração ao tocar" value={settings.padHaptics} onChange={v => update({ padHaptics: v })} />
        </Group>
        <Group title="Sobre">
          <Row label="Versão" value={`${APP_VERSION}${APP_FLAVOR === 'personal' ? ' · pessoal' : ''}`} />
          <Row label="Motor de áudio" value={engine.kind === 'native' ? 'Nativo (Rust)' : 'Demonstração (sem áudio)'} />
          <Row label="Licença" value="AGPL-3.0-or-later" />
        </Group>
      </ScrollView>
    </Screen>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  const theme = usePalette();
  return (
    <View style={styles.group}>
      <Text accessibilityRole="header" style={[styles.groupTitle, { color: theme.muted }]}>{title}</Text>
      <View style={[styles.groupPanel, { backgroundColor: theme.surface, borderColor: theme.border }]}>{children}</View>
    </View>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  const theme = usePalette();
  return (
    <View style={styles.row} accessible accessibilityLabel={`${label}: ${value}`}>
      <Text style={{ color: theme.ink, fontWeight: '700', flex: 1 }}>{label}</Text>
      <Text style={{ color: theme.muted, flex: 1, textAlign: 'right' }}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  content: { gap: 18, paddingTop: 16, maxWidth: 760, width: '100%', alignSelf: 'center' },
  group: { gap: 8 },
  groupPanel: { borderRadius: 14, gap: 9, padding: 12, borderWidth: StyleSheet.hairlineWidth },
  groupTitle: { fontSize: 14, fontWeight: '700', letterSpacing: -0.15 },
  label: { fontWeight: '700', fontSize: 14 },
  note: { fontSize: 12, lineHeight: 17 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 44 },
});
