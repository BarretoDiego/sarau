import { Image } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import { memo, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Linking, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { useRouter } from '../../nav/router';
import { ControlButton } from '../../ui/controls';
import { SarauIcon } from '../../ui/icons';
import { Sheet } from '../../ui/sheet';
import { usePalette } from '../../vendor/vitrola/primitives';
import {
  FAMILY_COLORS, choiceId, instrumentCredits, instrumentDisplayName, linkSegments, soundOptions,
  type SoundOption, type SoundSlot,
} from './sound-catalog';
import { soundCardText } from './sound-card';
import type { SoundController, SoundState } from './sound-controller';

const VOICE_ART: Record<string, number> = {
  nylon: require('../../../assets/instruments/strings/nylon-wide.webp'),
  steel: require('../../../assets/instruments/strings/steel-wide.webp'),
  electric: require('../../../assets/instruments/strings/electric-wide.webp'),
  bass: require('../../../assets/instruments/strings/bass-wide.webp'),
  strings: require('../../../assets/instruments/strings/strings-wide.webp'),
  drums: require('../../../assets/instruments/drums/snare.webp'),
};
const SLOT_TITLES: Record<SoundSlot, string> = { keys: 'Teclas', strings: 'Cordas', drums: 'Bateria' };

function monogram(name: string) {
  const words = name.split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[1][0] : name.slice(0, 2)).toUpperCase();
}

/** Arte do card: as ilustrações do Sarau quando o timbre combina, senão cor da família + monograma. */
function cardArt(option: SoundOption): { image?: number; keyboard?: boolean; colors: readonly [string, string]; mark: string } {
  if (option.kind === 'synth') {
    return { image: VOICE_ART[option.voice], keyboard: option.voice === 'piano', colors: FAMILY_COLORS[option.voice === 'drums' ? 'drums' : option.voice === 'piano' ? 'keys' : 'strings'], mark: monogram(option.name) };
  }
  const { instrument } = option;
  const colors = FAMILY_COLORS[instrument.family] ?? FAMILY_COLORS.other;
  const image = instrument.family === 'strings' || instrument.family === 'bass' || instrument.family === 'drums' ? VOICE_ART[option.voice] : undefined;
  return { image, keyboard: instrument.family === 'keys', colors, mark: monogram(instrumentDisplayName(instrument)) };
}

const BLACK_AFTER = [true, true, false, true, true, true, false];
/** Teclado estilizado (uma oitava e meia) para os cards de teclas. */
function KeyboardArt() {
  return <View style={styles.keyboard} pointerEvents="none">
    {Array.from({ length: 10 }, (_, index) => (
      <View key={index} style={styles.whiteKey}>
        {BLACK_AFTER[index % 7] && index < 9 ? <View style={styles.blackKey} /> : null}
      </View>
    ))}
  </View>;
}

export function SoundBrowser({ slot, state, controller, onClose, onPreviewSynth, kitReady }: {
  slot: SoundSlot;
  state: SoundState;
  controller: SoundController;
  onClose(): void;
  onPreviewSynth?: (option: SoundOption) => void;
  kitReady: boolean;
}) {
  const theme = usePalette();
  const { go } = useRouter();
  const { width, height } = useWindowDimensions();
  const landscape = width > height;
  const columns = width >= 900 ? 4 : width >= 600 || landscape ? 3 : 2;
  const options = useMemo(() => soundOptions(slot, state.instruments), [slot, state.instruments]);
  const synth = options.filter(option => option.kind === 'synth');
  const acervo = options.filter(option => option.kind === 'acervo');
  const current = choiceId(state.prefs.choices[slot]);
  const job = state.jobs[slot];
  const acervoIds = useMemo(() => acervo.map(option => option.kind === 'acervo' ? option.instrument.itemId : '').join(','), [acervo]);

  useEffect(() => {
    if (acervoIds) void controller.plan(acervoIds.split(','));
  }, [acervoIds, controller]);
  useEffect(() => () => controller.stopPreview(), [controller]);

  const cardWidth = `${Math.floor(100 / columns) - 1.5}%` as const;
  const renderCard = (option: SoundOption) => (
    <SoundCard key={option.id} option={option} state={state} selected={current === option.id} width={cardWidth}
      busy={job?.phase === 'decode' || !kitReady}
      onSelect={() => { controller.stopPreview(); void controller.select(slot, option); }}
      onPreview={option.kind === 'acervo' ? () => void controller.preview(option) : onPreviewSynth && current === `synth:${option.voice}` ? () => onPreviewSynth(option) : undefined}
      onRetry={() => void controller.select(slot, option)} />
  );

  return (
    <Sheet visible onClose={onClose} title={`Som · ${SLOT_TITLES[slot]}`} heightRatio={landscape ? 0.92 : 0.82}>
      <ScrollView contentContainerStyle={styles.content}>
        {job ? (
          <View accessibilityLiveRegion="polite" style={[styles.banner, { backgroundColor: theme.elevated, borderColor: theme.border }]}>
            <ActivityIndicator color={theme.accent} />
            <View style={styles.bannerText}>
              <Text style={[styles.bannerTitle, { color: theme.ink }]} numberOfLines={1}>
                {job.phase === 'download' ? `Baixando ${job.name} · ${Math.round(job.fraction * 100)}%` : `Preparando ${job.name}…`}
              </Text>
              <Text style={[styles.caption, { color: theme.muted }]}>O som atual continua tocando até a troca.</Text>
              <View style={[styles.progressTrack, { backgroundColor: theme.border }]}>
                <View style={[styles.progressFill, { backgroundColor: theme.accent, width: `${Math.max(3, Math.round(job.fraction * 100))}%` }]} />
              </View>
            </View>
            {job.phase === 'download' ? <ControlButton label={`Cancelar download de ${job.name}`} text="Cancelar" onPress={() => controller.cancel(slot)} /> : null}
          </View>
        ) : null}
        {state.slotErrors[slot] ? <Text accessibilityLiveRegion="polite" style={[styles.caption, { color: theme.danger }]}>{state.slotErrors[slot]}</Text> : null}
        {!kitReady ? <Text style={[styles.caption, { color: theme.muted }]}>Aguardando os timbres do Sarau para trocar de som…</Text> : null}

        <Text accessibilityRole="header" style={[styles.section, { color: theme.ink }]}>Sarau (sintetizado)</Text>
        <View style={styles.grid}>{synth.map(renderCard)}</View>

        <View style={styles.sectionRow}>
          <Text accessibilityRole="header" style={[styles.section, { color: theme.ink }]}>Acervo</Text>
          {state.access !== 'unpaired' ? <ControlButton label="Atualizar a lista de instrumentos do Acervo" icon="refresh"
            disabled={state.catalog === 'loading'} onPress={() => void controller.refreshCatalog()} /> : null}
        </View>
        {state.access === 'demo' ? <Text style={[styles.caption, { color: theme.muted }]}>Demonstração: instrumentos e downloads simulados.</Text> : null}
        {state.access === 'unpaired' ? (
          <View style={[styles.notice, { backgroundColor: theme.surface, borderColor: theme.border }]}>
            <SarauIcon name="server" color={theme.accent} size={22} />
            <View style={styles.bannerText}>
              <Text style={[styles.bannerTitle, { color: theme.ink }]}>Instrumentos reais do seu Acervo</Text>
              <Text style={[styles.caption, { color: theme.muted }]}>
                Pareie o servidor Sarau para baixar pianos, violões, baixos, sopros e baterias gravados. O que já foi baixado continua aqui.
              </Text>
            </View>
            <ControlButton label="Parear com o servidor Sarau" text="Parear" icon="qr" primary onPress={() => { onClose(); go('pairing'); }} />
          </View>
        ) : null}
        {state.catalog === 'loading' && !acervo.length ? <ActivityIndicator style={styles.loading} color={theme.accent} /> : null}
        {state.catalog === 'error' ? (
          <View style={styles.sectionRow}>
            <Text accessibilityLiveRegion="polite" style={[styles.caption, styles.grow, { color: theme.danger }]}>{state.catalogError}</Text>
            <ControlButton label="Tentar carregar os instrumentos do Acervo de novo" text="Tentar de novo" onPress={() => void controller.refreshCatalog()} />
          </View>
        ) : null}
        {state.catalog === 'ready' && !acervo.length ? (
          <Text style={[styles.caption, { color: theme.muted }]}>Nenhum instrumento do Acervo combina com {SLOT_TITLES[slot].toLowerCase()} ainda.</Text>
        ) : null}
        <View style={styles.grid}>{acervo.map(renderCard)}</View>
        {acervo.length ? <Credits options={acervo} /> : null}
      </ScrollView>
    </Sheet>
  );
}

const SoundCard = memo(function SoundCard({ option, state, selected, width, busy, onSelect, onPreview, onRetry }: {
  option: SoundOption;
  state: SoundState;
  selected: boolean;
  width: `${number}%`;
  busy: boolean;
  onSelect(): void;
  onPreview?: () => void;
  onRetry(): void;
}) {
  const theme = usePalette();
  const art = cardArt(option);
  const acervo = option.kind === 'acervo' ? option.instrument : null;
  const status = acervo ? state.items[acervo.itemId] : undefined;
  const plan = acervo ? state.plans[acervo.itemId] : undefined;
  const loadingHere = state.jobs && Object.values(state.jobs).some(job => job?.optionId === option.id);
  const previewing = state.previewing === option.id;
  const text = soundCardText(option, { selected, status, plan });
  const name = text.title;
  const statusColor = text.tone === 'accent' ? theme.accent : text.tone === 'danger' ? theme.danger : theme.muted;

  return (
    <View style={[styles.card, { width, minWidth: 148, borderColor: selected ? theme.accent : theme.border, backgroundColor: theme.surface }]}>
      <Pressable accessibilityRole="button" accessibilityLabel={text.accessibilityLabel} accessibilityState={{ selected, disabled: busy }}
        accessibilityHint={selected ? undefined : acervo && status?.state !== 'ready' ? 'Baixa e passa a usar este som' : 'Passa a usar este som'}
        disabled={busy} onPress={status?.state === 'error' ? onRetry : onSelect}
        style={({ pressed }) => [styles.cardPress, { opacity: busy && !loadingHere ? 0.6 : pressed ? 0.85 : 1 }]}>
        <View style={styles.art}>
          <LinearGradient colors={art.colors} style={StyleSheet.absoluteFill} />
          {art.keyboard ? <KeyboardArt />
            : art.image ? <Image accessible={false} source={art.image} contentFit="cover" style={StyleSheet.absoluteFill} />
            : <Text style={styles.mark}>{art.mark}</Text>}
          {selected ? <View style={[styles.check, { backgroundColor: theme.accent }]}><SarauIcon name="check" color={theme.accentInk} size={14} /></View> : null}
          {status?.state === 'downloading' ? (
            <View style={styles.artProgress}><View style={[styles.artProgressFill, { width: `${Math.round(status.fraction * 100)}%`, backgroundColor: theme.accent }]} /></View>
          ) : null}
        </View>
        <View style={styles.cardBody}>
          <Text numberOfLines={2} style={[styles.cardTitle, { color: theme.ink }]}>{name}</Text>
          <Text numberOfLines={1} style={[styles.caption, { color: theme.muted }]}>{text.family}</Text>
          {text.details ? <Text numberOfLines={2} style={[styles.small, { color: theme.muted }]}>{text.details}</Text> : null}
        </View>
      </Pressable>
      <View style={styles.cardFooter}>
        <Text numberOfLines={2} style={[styles.status, { color: statusColor }]}>{text.status}</Text>
        {onPreview ? (
          <ControlButton label={previewing ? `Parar prévia de ${name}` : `Ouvir prévia de ${name}`} icon={previewing ? 'stop' : 'headphones'}
            active={previewing} onPress={onPreview} />
        ) : null}
      </View>
    </View>
  );
});

/** Créditos e licenças dos instrumentos do Acervo listados (recolhido por padrão). */
function Credits({ options }: { options: readonly SoundOption[] }) {
  const theme = usePalette();
  const [open, setOpen] = useState(false);
  const credits = options.flatMap(option => option.kind === 'acervo' ? [instrumentCredits(option.instrument)] : []);
  const link = (url: string, text: string, key: string) => (
    <Text key={key} accessibilityRole="link" accessibilityHint="Abre no navegador" suppressHighlighting
      onPress={() => void Linking.openURL(url).catch(() => {})} style={[styles.link, { color: theme.accent }]}>{text}</Text>
  );
  return (
    <View style={[styles.credits, { borderColor: theme.border }]}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }}
        accessibilityLabel={open ? 'Ocultar créditos e licenças' : 'Mostrar créditos e licenças dos instrumentos'}
        onPress={() => setOpen(value => !value)} style={({ pressed }) => [styles.creditsToggle, { opacity: pressed ? 0.7 : 1 }]}>
        <Text style={[styles.section, styles.grow, { color: theme.ink }]}>Créditos</Text>
        <SarauIcon name={open ? 'chevronUp' : 'chevronDown'} color={theme.muted} size={18} />
      </Pressable>
      {open ? credits.map(credit => (
        <View key={`${credit.item}:${credit.pack}`} style={styles.credit}>
          <Text style={[styles.bannerTitle, { color: theme.ink }]}>{credit.title}</Text>
          <Text selectable style={[styles.small, { color: theme.muted }]}>
            {credit.pack ? `${credit.pack} · ` : ''}{credit.item}
          </Text>
          <Text style={[styles.small, { color: theme.muted }]}>
            {'Licença '}{credit.licenseUrl ? link(credit.licenseUrl, credit.license, 'license') : credit.license}
          </Text>
          {credit.attribution ? <Text selectable style={[styles.small, { color: theme.muted }]}>
            {linkSegments(credit.attribution).map((part, index) => part.url ? link(part.url, part.text, String(index)) : part.text)}
          </Text> : null}
        </View>
      )) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  content: { padding: 12, gap: 10, paddingBottom: 28 },
  section: { fontSize: 15, fontWeight: '800', marginTop: 4 },
  sectionRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  grow: { flex: 1 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  card: { borderRadius: 14, borderCurve: 'continuous', borderWidth: 1.5, overflow: 'hidden' },
  cardPress: { minHeight: 44 },
  art: { height: 64, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  mark: { color: '#F5EDE3', fontSize: 26, fontWeight: '900', letterSpacing: 1 },
  credits: { borderTopWidth: StyleSheet.hairlineWidth, marginTop: 6, paddingTop: 4, gap: 10 },
  creditsToggle: { flexDirection: 'row', alignItems: 'center', minHeight: 44, gap: 8 },
  credit: { gap: 2 },
  link: { textDecorationLine: 'underline' },
  keyboard: { ...StyleSheet.absoluteFill, flexDirection: 'row', paddingHorizontal: 10, paddingTop: 10, gap: 2 },
  whiteKey: { flex: 1, backgroundColor: '#F1ECE2', borderBottomLeftRadius: 4, borderBottomRightRadius: 4 },
  blackKey: { position: 'absolute', right: '-32%', width: '62%', height: '58%', zIndex: 1, backgroundColor: '#17141C',
    borderBottomLeftRadius: 3, borderBottomRightRadius: 3 },
  check: { position: 'absolute', top: 6, right: 6, width: 24, height: 24, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  artProgress: { position: 'absolute', left: 0, right: 0, bottom: 0, height: 4, backgroundColor: '#00000066' },
  artProgressFill: { height: 4 },
  cardBody: { padding: 9, gap: 2 },
  cardTitle: { fontSize: 14, fontWeight: '800' },
  caption: { fontSize: 12, lineHeight: 16, fontWeight: '500' },
  small: { fontSize: 11, lineHeight: 15 },
  status: { flex: 1, fontSize: 12, fontWeight: '800' },
  cardFooter: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 9, paddingBottom: 8, minHeight: 44 },
  banner: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 10, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth },
  bannerText: { flex: 1, minWidth: 0, gap: 3 },
  bannerTitle: { fontSize: 14, fontWeight: '800' },
  progressTrack: { height: 4, borderRadius: 2, overflow: 'hidden', marginTop: 3 },
  progressFill: { height: 4 },
  notice: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10, padding: 12, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth },
  loading: { padding: 16 },
});
