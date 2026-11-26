import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, useColorScheme, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useSettings } from '../../config/settings';
import { useEngine, useEngineState, useMasterVu } from '../../engine';
import type { DeckIndex, TrackSource } from '../../engine/types';
import { useLibrary } from '../../library/provider';
import type { LibraryTrack } from '../../library/types';
import { useRouter } from '../../nav/router';
import { ControlButton, Fader, Segmented } from '../../ui/controls';
import { RecordButton } from '../../ui/record-button';
import { usePaletteFor } from '../../ui/cover';
import { SarauIcon } from '../../ui/icons';
import { useFormFactor } from '../../ui/layout';
import { LibraryPanel, LibrarySheet, type PickTarget } from '../../ui/library-panel';
import { blendPalettes, mixHex } from '../../ui/palette-blend';
import { DemoBadge, Screen } from '../../ui/screen';
import { Sheet } from '../../ui/sheet';
import { VuMeter } from '../../ui/vu';
import type { ArtworkPalette } from '../../vendor/vitrola/artwork-palette';
import { GlassSurface } from '../../vendor/vitrola/glass';
import { hapticSelection } from '../../vendor/vitrola/haptics';
import { usePalette } from '../../vendor/vitrola/primitives';
import { formatDb } from '../../ui/format';
import {
  ChannelFader, CompactHotCues, DECK_NAMES, DeckHeader, DeckKeylock, DeckMonitor, DeckOverview, DeckPlatter, DeckTransport, DeckWaveform, HotCues,
  LoopControls, PitchFader, useDjFaderOptions,
} from './deck-parts';
import { DjSliderSettings } from './dj-slider-settings';
import { useMixerState, type MixerState } from './mixer-state';

type DeckPalettes = [ArtworkPalette, ArtworkPalette];
type ActiveDeck = 0 | 1;
type ToolsPanel = 'eq' | 'cues' | 'loops' | 'pitch' | 'mix';
/** Onde a folha "Controles" abre (ex.: o "Mais" dos hot cues abre em Cues do deck certo). */
type ToolsTarget = { deck: ActiveDeck; panel: ToolsPanel };

/**
 * Modo DJ (dj.md §6): dois decks + mixer. Cada deck pega a paleta da própria capa e o fundo ambiente
 * mistura as duas seguindo o crossfader. Layouts: celular paisagem (principal), celular retrato,
 * iPad paisagem e iPad retrato (pilha do mesmo componente).
 */
export function DjScreen() {
  const engine = useEngine();
  const library = useLibrary();
  const { intent, consume, route } = useRouter();
  const mixer = useMixerState();
  const { formFactor, width, height } = useFormFactor();
  const theme = usePalette();
  const light = useColorScheme() === 'light';
  const phone = formFactor.startsWith('phone');
  const wideTools = formFactor.endsWith('landscape') && width >= 680;
  const [libraryOpen, setLibraryOpen] = useState(!phone);
  const [loadTarget, setLoadTarget] = useState<ActiveDeck | null>(null);
  const [controlsOpen, setControlsOpen] = useState(false);
  const [toolsTarget, setToolsTarget] = useState<ToolsTarget & { opened: number }>({ deck: 0, panel: 'eq', opened: 0 });
  // Último pedido de cada deck, para "Tentar de novo" quando a carga falha.
  const lastSources = useRef<(TrackSource | undefined)[]>([]);
  const [loopSizes, setLoopSizes] = useState<[number, number]>([4, 4]);
  const setLoopSize = useCallback((deck: ActiveDeck, size: number) => {
    setLoopSizes(([a, b]) => deck === 0 ? [size, b] : [a, size]);
  }, []);
  const seeds = useEngineState(s => `${s.decks[0]?.coverSeed ?? ''}§${s.decks[1]?.coverSeed ?? ''}`, 4);
  const [seedA, seedB] = seeds.split('§');
  const artworkA = usePaletteFor(seedA || 'console-sarau-a-01');
  const artworkB = usePaletteFor(seedB || 'console-sarau-b-04');
  // Keep A and B identifiable when both tracks share very similar cover colors.
  const paletteA = useMemo(() => ({
    ...artworkA, accent: light ? '#206A61' : '#90D8D0', accentInk: light ? '#FFFFFF' : '#133A36',
  }), [artworkA, light]);
  const paletteB = useMemo(() => ({
    ...artworkB, accent: light ? '#8C4828' : '#F5BE91', accentInk: light ? '#FFFFFF' : '#492A1C',
  }), [artworkB, light]);
  const palettes: DeckPalettes = [paletteA, paletteB];
  const ambient = useMemo(() => {
    const blended = blendPalettes(artworkA, artworkB, mixer.crossfader);
    return {
      ...blended,
      hero: blended.hero.map(color => mixHex(color, theme.background, 0.58)) as [string, string, string],
      glow: mixHex(blended.glow, theme.background, 0.42),
    };
  }, [artworkA, artworkB, mixer.crossfader, theme.background]);

  useEffect(() => {
    if (route !== 'dj') {
      setLibraryOpen(false);
      setControlsOpen(false);
    }
  }, [route]);

  const load = useCallback((track: LibraryTrack, deck: DeckIndex) => {
    const source = library.trackSource(track);
    lastSources.current[deck] = source;
    engine.loadTrack(deck, source);
    hapticSelection();
  }, [engine, library]);
  const retry = useCallback((deck: ActiveDeck) => {
    const source = lastSources.current[deck];
    if (source) engine.loadTrack(deck, source);
  }, [engine]);

  // Primeira visita no demo: carrega duas faixas para a tela não nascer vazia.
  useEffect(() => {
    const snap = engine.getSnapshot();
    if (library.demo && !snap.decks[0]?.loaded && !snap.decks[1]?.loaded) {
      void library.browse('demo').then(({ tracks }) => {
        const current = engine.getSnapshot();
        if (tracks[0] && !current.decks[0]?.loaded) load(tracks[0], 0);
        if (tracks[1] && !current.decks[1]?.loaded) load(tracks[1], 1);
      });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Deep link "Mixar no Sarau": carrega no deck pedido ou no primeiro deck parado.
  useEffect(() => {
    if (route !== 'dj' || intent?.kind !== 'dj-load') return;
    const snap = engine.getSnapshot();
    const deck: DeckIndex = intent.deck ?? (!snap.decks[0]?.playing ? 0 : !snap.decks[1]?.playing ? 1 : 0);
    load(intent.track, deck);
    consume();
  }, [route, intent, consume, engine, load]);

  const targets: PickTarget[] = useMemo(() => [
    { id: '0', label: 'A', accessibilityLabel: 'Carregar no deck A', color: paletteA.accent },
    { id: '1', label: 'B', accessibilityLabel: 'Carregar no deck B', color: paletteB.accent },
  ], [paletteA.accent, paletteB.accent]);
  const onPick = useCallback((track: LibraryTrack, target: string) => {
    load(track, Number(target) as DeckIndex);
    if (phone || loadTarget !== null) setLibraryOpen(false);
  }, [load, phone, loadTarget]);

  const openLibrary = useCallback((deck?: ActiveDeck) => {
    setLoadTarget(deck ?? null);
    setLibraryOpen(true);
  }, []);
  const props: LayoutProps = {
    palettes, mixer, openLibrary, retry, openControls: (target?: ToolsTarget) => {
      if (phone) setLibraryOpen(false);
      setToolsTarget(current => ({ ...(target ?? current), opened: current.opened + 1 }));
      setControlsOpen(true);
    }, width, height,
  };
  const libraryTitle = loadTarget === null ? 'Biblioteca' : `Biblioteca · Deck ${loadTarget === 0 ? 'A' : 'B'}`;
  const visibleTargets = loadTarget === null ? targets : [targets[loadTarget]];
  return (
    <Screen palette={ambient} glowHeight={formFactor === 'phone-landscape' ? 260 : 420}>
      {formFactor === 'phone-landscape' ? <PhoneLandscape {...props} />
        : formFactor === 'phone-portrait' ? <PhonePortrait {...props} />
          : <Tablet {...props} portrait={formFactor === 'tablet-portrait'} libraryOpen={libraryOpen}
              closeLibrary={() => setLibraryOpen(false)} libraryTitle={libraryTitle}
              library={<LibraryPanel mode="dj" targets={visibleTargets} onPick={onPick} />} />}
      {route === 'dj' && phone ? (
        <LibrarySheet visible={libraryOpen} onClose={() => setLibraryOpen(false)} title={libraryTitle}>
          <LibraryPanel mode="dj" targets={visibleTargets} onPick={onPick} compact={formFactor === 'phone-landscape'} />
        </LibrarySheet>
      ) : null}
      {route === 'dj' ? (
        <Sheet visible={controlsOpen} onClose={() => setControlsOpen(false)} title="Controles dos decks" heightRatio={formFactor === 'phone-landscape' ? 0.92 : 0.70}>
          <DjTools key={toolsTarget.opened} initial={toolsTarget} mixer={mixer} palettes={palettes} wide={wideTools} loopSizes={loopSizes} onLoopSizeChange={setLoopSize} />
        </Sheet>
      ) : null}
    </Screen>
  );
}

type LayoutProps = {
  palettes: DeckPalettes;
  mixer: MixerState;
  openLibrary: (deck?: ActiveDeck) => void;
  openControls: (target?: ToolsTarget) => void;
  retry: (deck: ActiveDeck) => void;
  width: number;
  height: number;
};

function DjTopBar({ openLibrary, controls, compact }: { openLibrary: () => void; controls?: React.ReactNode; compact?: boolean }) {
  const theme = usePalette();
  const { back } = useRouter();
  const library = useLibrary();
  return (
    <GlassSurface style={styles.topBar}>
      <Pressable accessibilityRole="button" accessibilityLabel="Voltar aos modos" onPress={back} style={styles.iconHit}>
        <SarauIcon name="back" color={theme.ink} />
      </Pressable>
      <Text accessibilityRole="header" style={[styles.modeTitle, { color: theme.ink }]}>DJ</Text>
      {library.demo ? <DemoBadge /> : null}
      <View style={{ flex: 1 }} />
      <MasterMeter />
      <XrunBadge compact={compact} />
      {controls}
      <RecordButton label="dj" compact={compact} />
      <ControlButton label="Abrir biblioteca" icon="library" text={compact ? undefined : 'Biblioteca'} onPress={openLibrary} />
    </GlassSurface>
  );
}

function XrunBadge({ compact }: { compact?: boolean }) {
  const theme = usePalette();
  const xruns = useEngineState(s => s.xruns, 2);
  return xruns > 0 ? (
    <View accessible accessibilityLabel={`${xruns} interrupções de áudio`} style={styles.xrun}>
      <SarauIcon name="warning" size={14} color={theme.danger} />
      {compact ? null : <Text style={[styles.meterText, { color: theme.danger }]} maxFontSizeMultiplier={1.2}>{xruns}</Text>}
    </View>
  ) : null;
}

function Crossfader({ mixer, palettes, length, fill }: { mixer: MixerState; palettes: DeckPalettes; length?: number; fill?: boolean }) {
  const theme = usePalette();
  const faderOptions = useDjFaderOptions(0.05);
  return (
    <View style={[styles.crossfader, fill && styles.flex1]}>
      <Text style={[styles.xfLabel, { color: palettes[0].accent }]} maxFontSizeMultiplier={1.3}>A</Text>
      <View style={length ? undefined : styles.flex1}>
        <Fader label="Crossfader" orientation="horizontal" value={mixer.crossfader} min={-1} max={1} center length={length} onChange={mixer.setCrossfader}
          {...faderOptions}
          valueText={Math.abs(mixer.crossfader) < 0.03 ? 'centro' : mixer.crossfader < 0 ? `${Math.round(-mixer.crossfader * 100)} % para A` : `${Math.round(mixer.crossfader * 100)} % para B`}
          color={theme.ink} />
      </View>
      <Text style={[styles.xfLabel, { color: palettes[1].accent }]} maxFontSizeMultiplier={1.3}>B</Text>
    </View>
  );
}

/** Keeps both decks and the mix visible on short, wide phone screens. */
function PhoneLandscape({ palettes, mixer, openLibrary, openControls, retry, width, height }: LayoutProps) {
  const insets = useSafeAreaInsets();
  const { settings } = useSettings();
  const { back } = useRouter();
  const theme = usePalette();
  const usableW = width - insets.left - insets.right - 20;
  const usableH = height - Math.max(insets.top, 5) - Math.max(insets.bottom, 5);
  const consoleHeight = Math.max(305, usableH);
  const waveHeight = Math.max(30, Math.min(48, consoleHeight * 0.103));
  const roomForPitch = usableW >= 530;
  // Hot cues 2×2 ao lado do prato (#9): cabem quando sobra largura para um prato de ≥ 104 dp.
  const platterBesideCues = Math.floor(usableW / 2 - 6 - (roomForPitch ? 56 : 0) - 60 - 104 - 24);
  const showCues = platterBesideCues >= 104;
  const platter = Math.max(72, Math.min(194, Math.floor(consoleHeight - waveHeight - 158), Math.floor((usableW - 170) * 0.32),
    showCues ? platterBesideCues : Infinity));
  // Rodapé só com ícones abaixo de ~1000 dp: o crossfader ocupa o resto, com A e B sempre visíveis (#10).
  const iconsOnly = usableW < 1000;
  const surface = { backgroundColor: theme.surface, borderColor: theme.border };

  return (
    <ScrollView scrollEnabled={usableH < consoleHeight} showsVerticalScrollIndicator={false}
      contentContainerStyle={{ paddingLeft: insets.left + 10, paddingRight: insets.right + 10,
        paddingTop: Math.max(insets.top, 5), paddingBottom: Math.max(insets.bottom, 5) }}>
      <View style={[styles.console, surface, { height: consoleHeight }]}>
        <View style={[styles.displayStrip, { borderBottomColor: theme.border }]}>
          {([0, 1] as const).map(deck => (
            <View key={deck} style={styles.deckDisplay}>
              <DeckHeader deck={deck} palette={palettes[deck]} compact={usableW < 560} onLoad={() => openLibrary(deck)} onRetry={() => retry(deck)} />
              <DeckWaveform deck={deck} palette={palettes[deck]} height={waveHeight} />
            </View>
          ))}
        </View>
        <View style={styles.consoleBody}>
          {([0, 1] as const).map(deck => (
            <View key={deck} style={[styles.deckBed, deck === 1 && [styles.reverse, styles.deckDivider, { borderLeftColor: theme.border }]]}>
              {roomForPitch ? <PitchFader deck={deck} range={settings.pitchRange} length={platter} color={palettes[deck].accent} /> : null}
              <View style={styles.deckCol}>
                <DeckPlatter deck={deck} palette={palettes[deck]} size={platter} />
                <DeckTransport deck={deck} palette={palettes[deck]} compact />
              </View>
              {showCues ? <CompactHotCues deck={deck} palette={palettes[deck]} layout="grid" onMore={() => openControls({ deck, panel: 'cues' })} /> : null}
              <ChannelFader deck={deck} mixer={mixer} palette={palettes[deck]} length={Math.min(110, platter * 0.72)} />
            </View>
          ))}
        </View>
        <View style={[styles.consoleFoot, { borderTopColor: theme.border }]}>
          <View style={[styles.footerSide, { minWidth: iconsOnly ? 156 : 0 }]}>
            <ControlButton label="Voltar aos modos" icon="back" onPress={back} />
            <MasterMeter labelled={!iconsOnly} />
            <XrunBadge compact={iconsOnly} />
          </View>
          <Crossfader mixer={mixer} palettes={palettes} fill />
          <View style={[styles.footerSide, styles.footerSideEnd, { minWidth: iconsOnly ? 156 : 0 }]}>
            <ToolsButton onPress={() => openControls()} iconOnly={iconsOnly} />
            <RecordButton label="dj" compact={iconsOnly} />
            <ControlButton label="Abrir biblioteca" icon="library" text={iconsOnly ? undefined : 'Biblioteca'} onPress={openLibrary} />
          </View>
        </View>
      </View>
    </ScrollView>
  );
}

function MasterMeter({ labelled }: { labelled?: boolean }) {
  const value = useMasterVu();
  const theme = usePalette();
  return (
    <View accessible accessibilityLabel="Nível da saída principal" style={styles.masterVu}>
      <VuMeter level={value} height={23} width={5} />
      {labelled ? <Text style={[styles.meterText, { color: theme.muted }]} maxFontSizeMultiplier={1.2}>Master</Text> : null}
    </View>
  );
}

function PhonePortrait({ palettes, mixer, openLibrary, openControls, retry, width }: LayoutProps) {
  const insets = useSafeAreaInsets();
  const theme = usePalette();
  const availableWidth = width - insets.left - insets.right;
  const platter = Math.min(164, (availableWidth - 52) / 2);
  const compactTop = availableWidth < 365;
  const surface = { backgroundColor: theme.surface, borderColor: theme.border };
  return (
    <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={[styles.portrait,
      { paddingTop: insets.top + 5, paddingBottom: insets.bottom + 12, paddingLeft: insets.left + 10, paddingRight: insets.right + 10 }]}>
      <DjTopBar openLibrary={openLibrary} compact={compactTop} controls={<ToolsButton onPress={() => openControls()} iconOnly />} />
      <View style={[styles.portraitInstrument, surface]}>
        {([0, 1] as const).map(deck => (
          <View key={deck} style={[styles.portraitDeck, deck === 1 && [styles.deckDivider, { borderLeftColor: theme.border }]]}>
            <DeckHeader deck={deck} palette={palettes[deck]} compact onLoad={() => openLibrary(deck)} onRetry={() => retry(deck)} />
            <DeckWaveform deck={deck} palette={palettes[deck]} height={46} pxPerSec={44} />
            <View style={styles.deckCol}>
              <DeckPlatter deck={deck} palette={palettes[deck]} size={platter} />
              <DeckTransport deck={deck} palette={palettes[deck]} compact />
            </View>
          </View>
        ))}
      </View>
      <View style={[styles.panel, surface]}>
        <Crossfader mixer={mixer} palettes={palettes} />
        <ChannelVolumes mixer={mixer} palettes={palettes} />
      </View>
      <View style={[styles.panel, surface]}>
        <Text style={[styles.toolsLabel, { color: theme.ink }]} accessibilityRole="header">Hot cues</Text>
        {([0, 1] as const).map(deck => (
          <View key={deck} style={styles.cueStrip}>
            <Text style={[styles.xfLabel, styles.cueStripLabel, { color: palettes[deck].accent }]} maxFontSizeMultiplier={1.3}>{DECK_NAMES[deck]}</Text>
            <CompactHotCues deck={deck} palette={palettes[deck]} onMore={() => openControls({ deck, panel: 'cues' })} />
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

function ChannelVolumes({ mixer, palettes }: { mixer: MixerState; palettes: DeckPalettes }) {
  return (
    <View style={styles.volumePair}>
      {([0, 1] as const).map(deck => (
        <View key={deck} style={styles.flex1}>
          <DjSlider label={deck === 0 ? 'Volume A' : 'Volume B'} value={mixer.fader[deck]} min={0} max={1} step={0.05}
            readout={`${Math.round(mixer.fader[deck] * 100)} %`} accent={palettes[deck].accent}
            onChange={value => mixer.setFader(deck, value)} />
        </View>
      ))}
    </View>
  );
}

function ToolsButton({ onPress, iconOnly }: { onPress: () => void; iconOnly?: boolean }) {
  return <ControlButton label="Controles dos decks" icon="mixer" text={iconOnly ? undefined : 'Controles'} onPress={onPress} />;
}

function CrossfaderCurves({ mixer }: { mixer: MixerState }) {
  return <Segmented label="Curva do crossfader" value={mixer.curve} onChange={mixer.setCurve}
    options={[{ id: 'smooth', label: 'Suave' }, { id: 'linear', label: 'Linear' }, { id: 'scratch', label: 'Scratch' }]} />;
}

function DjTools({ initial, mixer, palettes, wide, loopSizes, onLoopSizeChange }: {
  initial: ToolsTarget;
  mixer: MixerState;
  palettes: DeckPalettes;
  wide: boolean;
  loopSizes: [number, number];
  onLoopSizeChange: (deck: ActiveDeck, size: number) => void;
}) {
  const { settings } = useSettings();
  const theme = usePalette();
  const [deck, setDeck] = useState<'a' | 'b'>(initial.deck === 0 ? 'a' : 'b');
  const [panel, setPanel] = useState<ToolsPanel>(initial.panel);
  const channel = deck === 'a' ? 0 : 1;
  const palette = palettes[channel];
  const filter = mixer.filter[channel];
  const readout = Math.abs(filter) < 0.03 ? 'Desligado' : `${Math.round(Math.abs(filter) * 100)} % ${filter < 0 ? 'passa-baixa' : 'passa-alta'}`;

  return (
    <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={styles.tools}>
      <View style={wide ? styles.toolsTabsWide : styles.toolsTabs}>
        {panel !== 'mix' ? <View style={wide ? styles.flex1 : undefined}>
          <Segmented label="Deck" value={deck} onChange={setDeck}
            options={[{ id: 'a', label: 'Deck A' }, { id: 'b', label: 'Deck B' }]} />
        </View> : null}
        <View style={wide ? { flex: 2 } : undefined}>
          <Segmented label="Controles do deck" value={panel} onChange={setPanel}
            options={[{ id: 'eq', label: 'EQ e filtro' }, { id: 'cues', label: 'Cues' }, { id: 'loops', label: 'Loops' }, { id: 'pitch', label: 'Pitch' }, { id: 'mix', label: 'Mix' }]} />
        </View>
      </View>
      {panel === 'eq' ? (
        <View style={[styles.sliderGroup, wide && styles.sliderGrid]}>
          {(['Graves', 'Médios', 'Agudos'] as const).map((label, band) => {
            const value = mixer.eq[channel][band];
            return <View key={label} style={wide ? styles.sliderCell : undefined}>
              <DjSlider label={label} value={value} min={0} max={2} step={0.05} center accent={palette.accent}
                readout={value <= 0.02 ? 'Cortado' : formatDb(20 * Math.log10(value))}
                onChange={next => mixer.setEq(channel, band as 0 | 1 | 2, next)} />
            </View>;
          })}
          <View style={wide ? styles.sliderCell : undefined}>
            <DjSlider label="Filtro" value={filter} min={-1} max={1} step={0.05} center accent={palette.accent} readout={readout}
              onChange={value => mixer.setFilter(channel, value)} />
          </View>
        </View>
      ) : panel === 'cues' ? <HotCues key={channel} deck={channel} palette={palette} />
        : panel === 'loops' ? <LoopControls deck={channel} palette={palette} size={loopSizes[channel]} onSizeChange={size => onLoopSizeChange(channel, size)} />
        : panel === 'mix' ? (
          <View style={styles.toolsTabs}>
            <Crossfader mixer={mixer} palettes={palettes} />
            <Text style={[styles.toolsLabel, { color: theme.ink }]}>Curva do crossfader</Text>
            <CrossfaderCurves mixer={mixer} />
            <DjSliderSettings />
          </View>
        ) : <View style={styles.sliderGroup}>
            <PitchFader deck={channel} range={settings.pitchRange} color={palette.accent} horizontal />
            <DeckKeylock deck={channel} palette={palette} />
            <DeckMonitor deck={channel} palette={palette} text="Pré-escuta" />
            {settings.cueRouting === 'masterOnly' ? <Text style={[styles.routeHint, { color: theme.muted }]}>
              Selecione uma saída de pré-escuta em Ajustes para usar o fone.
            </Text> : null}
          </View>}
    </ScrollView>
  );
}

function DjSlider({ label, value, readout, min, max, step, center, accent, onChange }: {
  label: string; value: number; readout: string; min: number; max: number; step: number; center?: boolean;
  accent: string; onChange: (value: number) => void;
}) {
  const theme = usePalette();
  const faderOptions = useDjFaderOptions(step);
  return (
    <View>
      <View style={styles.sliderLabel}>
        <Text style={{ color: theme.ink, fontSize: 13, fontWeight: '700' }}>{label}</Text>
        <Text style={{ color: theme.muted, fontSize: 12, fontVariant: ['tabular-nums'] }}>{readout}</Text>
      </View>
      <Fader label={label} orientation="horizontal" value={value} min={min} max={max} valueText={readout} center={center}
        color={accent} onChange={onChange} {...faderOptions} />
    </View>
  );
}

/** The console scrolls independently of the docked library on short tablet windows. */
function Tablet({ palettes, mixer, width, height, portrait, openLibrary, openControls, retry, libraryOpen, closeLibrary, libraryTitle, library }: LayoutProps & {
  portrait: boolean;
  libraryOpen: boolean;
  closeLibrary: () => void;
  libraryTitle: string;
  library: React.ReactNode;
}) {
  const insets = useSafeAreaInsets();
  const { settings } = useSettings();
  const { back } = useRouter();
  const theme = usePalette();
  const librarySource = useLibrary();
  const [expanded, setExpanded] = useState(false);
  const usableW = width - insets.left - insets.right - 24;
  const usableH = height - insets.top - insets.bottom;
  const jog = Math.min(portrait ? 226 : 200, usableW * (portrait ? 0.3 : 0.175));
  const libraryHeight = Math.min(560, usableH * (expanded ? 0.58 : portrait ? 0.36 : 0.43));
  const surface = { backgroundColor: theme.surface, borderColor: theme.border };
  return (
    <View style={[styles.fill, styles.tabletRoot, {
      paddingTop: insets.top + 5, paddingLeft: insets.left + 12, paddingRight: insets.right + 12, paddingBottom: insets.bottom + 5,
    }]}>
      <ScrollView style={styles.fill} showsVerticalScrollIndicator={false} contentContainerStyle={styles.tabletConsole}>
        <View style={[styles.console, surface]}>
          <View style={[styles.displayStrip, { borderBottomColor: theme.border }]}>
            {([0, 1] as const).map(deck => (
              <View key={deck} style={styles.deckDisplay}>
                <DeckHeader deck={deck} palette={palettes[deck]} compact={usableW < 760} onLoad={() => openLibrary(deck)} onRetry={() => retry(deck)} />
              </View>
            ))}
          </View>
          <View style={[styles.tabletDecks, portrait && styles.tabletDecksPortrait]}>
            {portrait ? null : <TabletJog deck={0} palette={palettes[0]} size={jog} range={settings.pitchRange} onMoreCues={() => openControls({ deck: 0, panel: 'cues' })} />}
            <View style={styles.tabletWaves}>
              {([0, 1] as const).map(deck => (
                <View key={deck} style={styles.wavePreviews}>
                  <DeckWaveform deck={deck} palette={palettes[deck]} height={portrait ? 58 : 70} pxPerSec={90} />
                  <DeckOverview deck={deck} palette={palettes[deck]} height={17} />
                </View>
              ))}
            </View>
            {portrait ? (
              <View style={styles.portraitDecks}>
                <TabletJog deck={0} palette={palettes[0]} size={jog} range={settings.pitchRange} onMoreCues={() => openControls({ deck: 0, panel: 'cues' })} />
                <TabletJog deck={1} palette={palettes[1]} size={jog} range={settings.pitchRange} onMoreCues={() => openControls({ deck: 1, panel: 'cues' })} />
              </View>
            ) : <TabletJog deck={1} palette={palettes[1]} size={jog} range={settings.pitchRange} onMoreCues={() => openControls({ deck: 1, panel: 'cues' })} />}
          </View>
        </View>
        <View style={[styles.panel, surface]}>
          <ChannelVolumes mixer={mixer} palettes={palettes} />
        </View>
      </ScrollView>
      {libraryOpen ? (
        <View style={[styles.tabletLibrary, surface, { height: libraryHeight }]}>
          <View style={[styles.tabletLibraryHeader, { borderBottomColor: theme.border }]}>
            <Text accessibilityRole="header" style={[styles.toolsLabel, styles.flex1, { color: theme.ink }]} numberOfLines={1}>
              {libraryTitle}
            </Text>
            <ControlButton label={expanded ? 'Reduzir biblioteca' : 'Ampliar biblioteca'}
              icon={expanded ? 'chevronDown' : 'chevronUp'} onPress={() => setExpanded(value => !value)} />
            <ControlButton label="Recolher painel da biblioteca" icon="close" onPress={closeLibrary} />
          </View>
          {library}
        </View>
      ) : null}
      <View style={[styles.tabletDock, surface]}>
        <View style={styles.footerLeading}>
          <ControlButton label="Voltar aos modos" icon="back" onPress={back} />
          <MasterMeter labelled={usableW >= 730} />
          <XrunBadge compact={usableW < 730} />
          {librarySource.demo && usableW >= 770 ? <DemoBadge /> : null}
        </View>
        <Crossfader mixer={mixer} palettes={palettes} length={Math.min(330, usableW * 0.38)} />
        <View style={styles.footerTrailing}>
          <RecordButton label="dj" compact={usableW < 735} />
          <ToolsButton onPress={() => openControls()} iconOnly={usableW < 735} />
          <ControlButton label={libraryOpen ? 'Fechar biblioteca' : 'Abrir biblioteca'} icon="library"
            text={usableW >= 735 ? 'Biblioteca' : undefined} active={libraryOpen}
            onPress={libraryOpen ? closeLibrary : () => openLibrary()} />
        </View>
      </View>
    </View>
  );
}

function TabletJog({ deck, palette, size, range, onMoreCues }: { deck: ActiveDeck; palette: ArtworkPalette; size: number; range: number; onMoreCues: () => void }) {
  return (
    <View style={[styles.jog, deck === 0 && styles.reverse]}>
      <View style={styles.deckCol}>
        <DeckPlatter deck={deck} palette={palette} size={size} />
        <DeckTransport deck={deck} palette={palette} compact />
      </View>
      <PitchFader deck={deck} range={range} length={size} color={palette.accent} />
      <CompactHotCues deck={deck} palette={palette} layout="grid" onMore={onMoreCues} />
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  flex1: { flex: 1, minWidth: 0 },
  topBar: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 6, minHeight: 48, borderRadius: 16 },
  iconHit: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  modeTitle: { fontSize: 17, fontWeight: '900', letterSpacing: -0.3 },
  masterVu: { paddingHorizontal: 4, flexDirection: 'row', alignItems: 'center', gap: 6 },
  meterText: { fontSize: 10, fontWeight: '600', includeFontPadding: false },
  xrun: { flexDirection: 'row', alignItems: 'center', gap: 3 },
  console: { borderRadius: 16, borderCurve: 'continuous', borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  displayStrip: { flexDirection: 'row', gap: 12, paddingHorizontal: 8, paddingBottom: 7, borderBottomWidth: StyleSheet.hairlineWidth },
  consoleBody: { flex: 1, flexDirection: 'row', alignItems: 'stretch', minHeight: 0 },
  deckDisplay: { flex: 1, minWidth: 0 },
  deckBed: { flex: 1, flexDirection: 'row', justifyContent: 'space-evenly', alignItems: 'center', minWidth: 0, paddingHorizontal: 3 },
  deckDivider: { borderLeftWidth: StyleSheet.hairlineWidth },
  consoleFoot: { minHeight: 49, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 5, borderTopWidth: StyleSheet.hairlineWidth },
  footerLeading: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 7 },
  footerSide: { flexShrink: 0, flexDirection: 'row', alignItems: 'center', gap: 5 },
  footerSideEnd: { justifyContent: 'flex-end' },
  cueStrip: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  cueStripLabel: { width: 14, textAlign: 'center' },
  footerTrailing: { flex: 1, minWidth: 0, flexDirection: 'row', justifyContent: 'flex-end', alignItems: 'center', gap: 5 },
  reverse: { flexDirection: 'row-reverse' },
  portrait: { gap: 9 },
  portraitInstrument: { flexDirection: 'row', borderRadius: 15, borderCurve: 'continuous', borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  portraitDeck: { flex: 1, minWidth: 0, padding: 6, gap: 7 },
  volumePair: { flexDirection: 'row', gap: 12 },
  deckCol: { alignItems: 'center', gap: 6 },
  crossfader: { flexDirection: 'row', alignItems: 'center', gap: 6, justifyContent: 'center' },
  xfLabel: { fontWeight: '900', fontSize: 14 },
  portraitDecks: { flexDirection: 'row', justifyContent: 'space-around', alignItems: 'flex-start' },
  panel: { borderRadius: 16, borderCurve: 'continuous', borderWidth: StyleSheet.hairlineWidth, padding: 10, gap: 8 },
  tools: { padding: 14, gap: 14 },
  toolsTabs: { gap: 9 },
  toolsTabsWide: { flexDirection: 'row', gap: 12 },
  toolsLabel: { fontSize: 13, fontWeight: '700' },
  routeHint: { fontSize: 12, lineHeight: 17, paddingHorizontal: 4, paddingVertical: 4 },
  sliderGroup: { gap: 4 },
  sliderGrid: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', rowGap: 8 },
  sliderCell: { width: '48%' },
  sliderLabel: { paddingHorizontal: 6, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  tabletRoot: { gap: 8 },
  tabletConsole: { gap: 8 },
  tabletDecks: { flexDirection: 'row', alignItems: 'center', gap: 14, padding: 10 },
  tabletDecksPortrait: { flexDirection: 'column', alignItems: 'stretch' },
  tabletWaves: { flex: 1, gap: 7, minWidth: 0 },
  wavePreviews: { gap: 3 },
  jog: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  tabletDock: { borderRadius: 12, borderCurve: 'continuous', borderWidth: StyleSheet.hairlineWidth,
    minHeight: 51, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 5 },
  tabletLibrary: { borderRadius: 16, borderCurve: 'continuous', borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  tabletLibraryHeader: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingLeft: 12,
    paddingRight: 4, paddingVertical: 2, borderBottomWidth: StyleSheet.hairlineWidth },
});
