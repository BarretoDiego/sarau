import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Platform, Pressable, StyleSheet, Text, View, useWindowDimensions, type LayoutChangeEvent } from 'react-native';
import { GestureDetector, usePanGesture } from 'react-native-gesture-handler';
import { Image } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import { useSettings } from '../../config/settings';
import { ControlButton } from '../../ui/controls';
import { SarauIcon } from '../../ui/icons';
import { alpha } from '../../vendor/vitrola/ambient';
import { hapticLight, hapticSelection } from '../../vendor/vitrola/haptics';
import { usePalette } from '../../vendor/vitrola/primitives';
import { PerformanceOptions, PerformanceSheet } from './PerformanceOptions';
import {
  COMPLEXITY_LABELS, DEFAULT_DRUM_PLACEMENTS, DRUM_GRID_SIZE, DRUM_INTENSITIES, DRUM_PIECES, DRUM_STEP_COUNT,
  INTENSITY_LABELS, drumPattern, gridPlacement, pieceSteps, type DrumPlacement,
} from './drum-pattern';
import { useDrumTransport } from './drum-transport';
import type { InstrumentPlayback } from './instrument-playback';
import { DRUM_GROOVES, dynamicVelocity, grooveMatches, type Dynamics } from './performance-settings';

const DRUM_ARTWORK = [
  require('../../../assets/instruments/drums/kick.webp'),
  require('../../../assets/instruments/drums/snare.webp'),
  require('../../../assets/instruments/drums/closed-hat.webp'),
  require('../../../assets/instruments/drums/open-hat.webp'),
  require('../../../assets/instruments/drums/floor-tom.webp'),
  require('../../../assets/instruments/drums/rack-tom.webp'),
  require('../../../assets/instruments/drums/clap.webp'),
  require('../../../assets/instruments/drums/crash.webp'),
] as const;

const SHORT_HAT_LABELS = new Map([['CF', 'Fechado'], ['CA', 'Aberto']]);
const MANUAL_DYNAMICS = [
  { id: 'responsive', label: 'Do ritmo' }, { id: 'soft', label: 'Mais suave' }, { id: 'strong', label: 'Mais forte' },
] as const;
const MIN_TOUCH_SIZE = 44;
const GRID_ROW_HEIGHT = 45;

export function DrumInstrument({ audio, bpm, active, sampleNames, onChooseSample, onResetSample, sampleBusy, soundButton, tone }: {
  audio: InstrumentPlayback;
  bpm: number;
  active: boolean;
  sampleNames?: Readonly<Partial<Record<number, string>>>;
  onChooseSample?: (piece: number) => void;
  onResetSample?: (piece: number) => void;
  sampleBusy?: boolean;
  /** Botão "Som" (kit). */
  soundButton?: ReactNode;
  /** Ajustes de timbre da peça selecionada, na folha de execução. */
  tone?: (piece: number) => ReactNode;
}) {
  const theme = usePalette();
  const { settings } = useSettings();
  const window = useWindowDimensions();
  const [width, setWidth] = useState(0);
  const [selected, setSelected] = useState(0);
  const [placements, setPlacements] = useState(DEFAULT_DRUM_PLACEMENTS);
  const [dynamics, setDynamics] = useState<Dynamics>('responsive');
  const [showPerformance, setShowPerformance] = useState(false);
  const [hit, setHit] = useState<number | null>(null);
  const hitTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pattern = useMemo(() => drumPattern(placements), [placements]);
  const transport = useDrumTransport(pattern, bpm, active, audio);
  const piece = DRUM_PIECES[selected];
  const sampleName = sampleNames?.[selected];
  const placement = placements[selected];
  const occupied = useMemo(() => {
    const steps = new Set<number>();
    placements.forEach((value, note) => {
      if (value) pieceSteps(note, value.complexity).forEach(step => steps.add(step));
    });
    return steps;
  }, [placements]);
  const fontGrowth = Math.max(0, window.fontScale - 1);
  const intensityWidth = Math.ceil(41 + 34 * fontGrowth);
  const minGridWidth = intensityWidth + DRUM_GRID_SIZE * MIN_TOUCH_SIZE + 24;
  const wide = width >= Math.max(610, Math.ceil(minGridWidth * 2.25) + 10);
  const compact = wide && window.width > window.height && window.height < 500;
  const pieceImageHeight = (wide ? 62 : 54) - (compact ? Math.min(22, fontGrowth * 25) : 0);

  useLayoutEffect(() => {
    if (!active) {
      setHit(null);
      setShowPerformance(false);
      return;
    }
    return () => clearTimeout(hitTimer.current);
  }, [active]);

  const selectAndPlay = (note: number) => {
    if (!active) return;
    setSelected(note);
    const intensity = placements[note]?.intensity;
    const velocity = dynamicVelocity(dynamics, intensity === undefined ? 0.75 : DRUM_INTENSITIES[intensity]);
    if (!audio.enabled || !audio.noteOn('drums', note, velocity)) return;
    clearTimeout(hitTimer.current);
    setHit(note);
    hitTimer.current = setTimeout(() => setHit(null), 115);
    if (settings.padHaptics) hapticLight();
  };

  const changePlacement = (note: number, value: DrumPlacement | null) => {
    if (!active) return;
    setPlacements(current => {
      const previous = current[note];
      if (previous?.complexity === value?.complexity && previous?.intensity === value?.intensity) return current;
      return current.map((item, index) => index === note ? value : item);
    });
    hapticSelection();
  };

  const transportControls = (
    <View style={[styles.transport, { backgroundColor: theme.surface, borderColor: theme.border }, compact && styles.compactTransport]}>
      <View style={[styles.transportMain, { flexBasis: 220 + 64 * fontGrowth }]}>
        <View style={[styles.transportInfo, { flexBasis: 84 + 40 * fontGrowth }]}>
          <View style={styles.transportTitle}>
            <SarauIcon name="waveform" size={18} color={compact ? '#DBC6FF' : theme.accent} />
            <Text accessibilityRole="header" style={[styles.title, { color: compact ? '#F5EDE3' : theme.ink }]}>Ritmo</Text>
            {transport.demo ? <Text style={[styles.caption, { color: compact ? '#C7C0CC' : theme.muted }]}>Sem áudio</Text> : null}
          </View>
          <View accessible accessibilityLabel={transport.step === null ? 'Compasso de 16 passos' : `Batida ${Math.floor(transport.step / 4) + 1} de 4`}
            style={styles.steps}>
            {[0, 4, 8, 12].map(first => (
              <View key={first} style={styles.stepGroup}>
                {Array.from({ length: DRUM_STEP_COUNT / 4 }, (_, index) => {
                  const step = first + index;
                  return <View key={step} style={[styles.tick, {
                    backgroundColor: transport.step === step ? (compact ? '#DBC6FF' : theme.accent)
                        : occupied.has(step) ? (compact ? '#9782B2' : alpha(theme.accent, 0.46))
                        : compact ? '#526775' : theme.border,
                  }]} />;
                })}
              </View>
            ))}
          </View>
        </View>
        <View style={styles.transportActions}>
          <ControlButton label="Configurar ritmo, execução e timbre da bateria" icon="mixer"
            onPress={() => setShowPerformance(true)} />
          <ControlButton label={transport.playing ? 'Parar ritmo' : 'Tocar ritmo'} text={transport.playing ? 'Parar' : 'Tocar'}
            icon={transport.playing ? 'stop' : 'play'} primary={!transport.playing} active={transport.playing}
            onPress={transport.playing ? transport.halt : transport.start} disabled={!transport.playing && (!pattern || !audio.enabled)} />
        </View>
      </View>
      {soundButton ? <View style={styles.transportSound}>{soundButton}</View> : null}
    </View>
  );

  const pads = (
    <View style={[styles.panel, styles.padsPanel, compact && styles.compactPadsPanel]}>
      <LinearGradient colors={['#26343C', '#141D26']} style={StyleSheet.absoluteFill} pointerEvents="none" />
      {compact ? transportControls : (
        <View style={styles.panelTitle}>
          <Text accessibilityRole="header" style={[styles.title, styles.kitTitle]}>Kit de bateria</Text>
        </View>
      )}
      {[0, 4].map(first => (
        <View key={first} style={styles.padRow}>
          {DRUM_PIECES.slice(first, first + 4).map((part, index) => {
            const id = first + index;
            const armed = id === selected;
            const placed = placements[id] !== null;
            const shortLabel = window.fontScale >= 1.3 ? SHORT_HAT_LABELS.get(part.mark) : undefined;
            return (
              <Pressable key={part.name} accessibilityRole="button" accessibilityState={{ selected: armed }}
                accessibilityLabel={audio.enabled ? `Tocar ${part.name}` : `Selecionar ${part.name}`}
                accessibilityHint={placed ? 'Peça incluída no ritmo.' : 'Peça fora do ritmo. Use a grade para incluir.'}
                accessibilityActions={Platform.OS === 'android' ? [{ name: 'activate' }] : undefined}
                onAccessibilityAction={event => { if (event.nativeEvent.actionName === 'activate') selectAndPlay(id); }}
                onAccessibilityTap={() => selectAndPlay(id)}
                android_disableSound
                onPressIn={() => selectAndPlay(id)}
                onPress={event => {
                  // Non-touch clicks bypass onPressIn.
                  if (!event.nativeEvent.changedTouches) selectAndPlay(id);
                }}
                style={({ pressed }) => [styles.pad, {
                  backgroundColor: pressed || hit === id ? '#49566B' : armed ? '#344152' : '#202D36',
                  borderColor: pressed || hit === id ? '#F2C1A4' : armed ? '#D5B6FC' : '#495460',
                }]}>
                {({ pressed }) => {
                  const struck = pressed || hit === id;
                  return <>
                    <View pointerEvents="none" style={styles.padArtwork}>
                      <Image accessible={false} source={DRUM_ARTWORK[id]} contentFit="contain"
                        style={[styles.pieceImage, { height: pieceImageHeight }, struck && styles.pieceImageStruck]} />
                    </View>
                    <View pointerEvents="none" style={[styles.padLamp, placed && styles.padLampPlaced]} />
                    <Text numberOfLines={shortLabel ? 1 : 2} adjustsFontSizeToFit={Boolean(shortLabel)}
                      style={[styles.padLabel, compact && styles.compactPadLabel, armed && styles.padLabelSelected]}>
                      {shortLabel ?? part.name}
                    </Text>
                  </>;
                }}
              </Pressable>
            );
          })}
        </View>
      ))}
    </View>
  );

  return (
    <View onLayout={event => setWidth(event.nativeEvent.layout.width)} style={styles.root}>
      {compact ? null : transportControls}
      {transport.error ? (
        <Text accessibilityLiveRegion="polite" style={[styles.caption, { color: theme.danger }]}>
          {transport.playing ? 'Não foi possível atualizar o ritmo.' : 'Não foi possível tocar o ritmo.'}
        </Text>
      ) : null}
      <View style={[styles.body, wide && styles.wideBody]}>
        {!wide || compact ? pads : null}
        <View style={[styles.panel, styles.gridPanel, compact && styles.compactGridPanel, { backgroundColor: theme.surface, borderColor: theme.border }]}>
          <View style={styles.selectedRow}>
            <View style={styles.selectedText}>
              <Text accessibilityRole="header" style={[styles.title, { color: theme.ink }]}>{piece.name}</Text>
              <Text accessibilityLiveRegion="polite" style={[styles.caption, { color: theme.muted }]}>
                {placement ? `${COMPLEXITY_LABELS[placement.complexity]} · ${INTENSITY_LABELS[placement.intensity]}` : 'Fora do ritmo. Escolha um ponto na grade.'}
              </Text>
              {sampleName ? <Text numberOfLines={2} style={[styles.sampleName, { color: theme.accent }]}>Som: {sampleName}</Text> : null}
            </View>
            <View style={styles.selectedActions}>
              {onChooseSample ? <ControlButton label={`Trocar som de ${piece.name}`} icon="library" text={compact ? undefined : 'Trocar som'}
                onPress={() => onChooseSample(selected)} disabled={sampleBusy} /> : null}
              {onResetSample && sampleName ? <ControlButton label={`Restaurar o som do kit em ${piece.name}`} icon="refresh"
                text={compact ? undefined : 'Som do kit'} disabled={sampleBusy} onPress={() => onResetSample(selected)} /> : null}
              <ControlButton label={`Tirar ${piece.name} do ritmo`} text="Tirar do ritmo" disabled={!placement}
                onPress={() => changePlacement(selected, null)} />
            </View>
          </View>
          <DrumGrid placements={placements} selected={selected} active={active} intensityWidth={intensityWidth} onPlacement={changePlacement} />
        </View>
        {wide && !compact ? pads : null}
      </View>
      {active && showPerformance ? <PerformanceSheet title="Ritmo e execução da bateria" onClose={() => setShowPerformance(false)}>
        <PerformanceOptions title="Levadas" options={DRUM_GROOVES} value={DRUM_GROOVES.find(groove => grooveMatches(placements, groove.placements))?.id}
          onChange={id => {
            const groove = DRUM_GROOVES.find(option => option.id === id);
            if (groove) setPlacements(groove.placements);
          }} />
        <PerformanceOptions title="Intensidade do toque" options={MANUAL_DYNAMICS} value={dynamics} onChange={setDynamics} />
        {tone?.(selected)}
        {onResetSample && sampleName ? <ControlButton label={`Restaurar o som do kit em ${piece.name}`}
          text="Restaurar som do kit" icon="refresh" disabled={sampleBusy}
          onPress={() => { setShowPerformance(false); onResetSample(selected); }} /> : null}
      </PerformanceSheet> : null}
    </View>
  );
}

function DrumGrid({ placements, selected, active, intensityWidth, onPlacement }: {
  placements: readonly (DrumPlacement | null)[];
  selected: number;
  active: boolean;
  intensityWidth: number;
  onPlacement: (note: number, value: DrumPlacement) => void;
}) {
  const theme = usePalette();
  const size = useRef({ width: 0, height: 0 });
  const dragging = useRef<number | null>(null);
  const [draft, setDraft] = useState<DrumPlacement | null>(null);
  useLayoutEffect(() => {
    if (!active) {
      dragging.current = null;
      setDraft(null);
    }
  }, [active]);
  const onLayout = (event: LayoutChangeEvent) => { size.current = event.nativeEvent.layout; };
  const position = ({ x, y }: { x: number; y: number }) => gridPlacement(x, y, size.current.width, size.current.height);
  const showDraft = (point: { x: number; y: number }) => {
    const value = position(point);
    if (!value) return;
    setDraft(current => current?.complexity === value.complexity && current.intensity === value.intensity ? current : value);
  };
  const drag = usePanGesture({
    enabled: active,
    runOnJS: true,
    minDistance: 9,
    maxPointers: 1,
    shouldCancelWhenOutside: false,
    onActivate: event => { dragging.current = selected; showDraft(event); },
    onUpdate: showDraft,
    onDeactivate: event => {
      const value = position(event);
      if (active && !event.canceled && dragging.current !== null && value) onPlacement(dragging.current, value);
    },
    onFinalize: () => { dragging.current = null; setDraft(null); },
  });

  return (
    <View>
      <View style={styles.matrix}>
        <View style={[styles.intensity, { width: intensityWidth }]}>
          {[...INTENSITY_LABELS].reverse().map(label => (
            <View key={label} style={styles.intensityCell}>
              <Text numberOfLines={1} style={[styles.axisLabel, { color: theme.muted }]}>{label}</Text>
            </View>
          ))}
        </View>
        <View style={styles.matrixBody}>
          <GestureDetector gesture={drag} touchAction="none">
            <View onLayout={onLayout} style={[styles.cells, { borderColor: theme.border }]}>
              {Array.from({ length: DRUM_GRID_SIZE }, (_, row) => {
                const intensity = DRUM_GRID_SIZE - row - 1;
                return (
                  <View key={intensity} style={styles.cellsRow}>
                    {COMPLEXITY_LABELS.map((complexityLabel, complexity) => {
                      const members = placements.flatMap((placement, note) => {
                        const point = draft && note === dragging.current ? draft : placement;
                        return point?.intensity === intensity && point.complexity === complexity ? [note] : [];
                      });
                      const relevant = members.includes(selected);
                      const marked = members.length > 0;
                      const label = `${complexityLabel}, intensidade ${INTENSITY_LABELS[intensity].toLowerCase()}`;
                      return (
                        <Pressable key={complexityLabel} accessibilityRole="button" accessibilityState={{ selected: relevant }}
                          accessibilityLabel={marked ? `${label}. ${members.map(note => DRUM_PIECES[note].name).join(', ')}` : label}
                          accessibilityHint={`Posicionar ${DRUM_PIECES[selected].name} neste ponto`}
                          onPress={() => onPlacement(selected, { complexity, intensity })}
                          style={({ pressed }) => [styles.cell, {
                            borderColor: theme.border,
                            backgroundColor: relevant || pressed ? theme.accent : marked ? theme.accentSoft
                              : alpha(theme.accent, 0.035 * (intensity + 1) + 0.018 * complexity),
                          }]}>
                          {({ pressed }) => marked ? (
                            <Text pointerEvents="none" numberOfLines={1} style={[styles.cellMark, { color: relevant || pressed ? theme.accentInk : theme.ink }]}>
                              {members.length <= 2 ? members.map(note => DRUM_PIECES[note].mark).join(' ') : `${members.length} peças`}
                            </Text>
                          ) : null}
                        </Pressable>
                      );
                    })}
                  </View>
                );
              })}
            </View>
          </GestureDetector>
          <View style={styles.complexity}>
            {COMPLEXITY_LABELS.map(label => (
              <Text key={label} style={[styles.axisLabel, styles.complexityLabel, { color: theme.muted }]}>{label}</Text>
            ))}
          </View>
        </View>
      </View>
      <Text style={[styles.axisTitle, { color: theme.muted }]}>Intensidade ↑  ·  Complexidade →</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: 10, minWidth: 0 },
  transport: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8, borderRadius: 14, borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth, padding: 8, paddingLeft: 12 },
  compactTransport: { backgroundColor: 'transparent', borderWidth: 0, padding: 0, paddingLeft: 2, gap: 8 },
  transportMain: { flexDirection: 'row', flexWrap: 'wrap', flexGrow: 1, maxWidth: '100%', alignItems: 'center', gap: 8 },
  transportInfo: { flexGrow: 1, gap: 5 },
  transportActions: { flexDirection: 'row', flexWrap: 'wrap', maxWidth: '100%', gap: 6 },
  transportSound: { maxWidth: '100%' },
  transportTitle: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 },
  title: { fontSize: 16, fontWeight: '700', letterSpacing: -0.22 },
  caption: { fontSize: 12, lineHeight: 16, fontWeight: '500' },
  steps: { flexDirection: 'row', gap: 5 },
  stepGroup: { flex: 1, flexDirection: 'row', gap: 2 },
  tick: { flex: 1, height: 5, borderRadius: 2 },
  body: { gap: 10 },
  wideBody: { flexDirection: 'row', alignItems: 'flex-start' },
  panel: { borderRadius: 14, borderCurve: 'continuous', borderWidth: StyleSheet.hairlineWidth, padding: 9, gap: 7, minWidth: 0 },
  padsPanel: { flex: 1, overflow: 'hidden', backgroundColor: '#141D26', borderColor: '#4B5964' },
  compactPadsPanel: { flex: 1.25, flexBasis: 0 },
  gridPanel: { flex: 1.18 },
  compactGridPanel: { flex: 1, flexBasis: 0 },
  panelTitle: { flexDirection: 'row', alignItems: 'baseline', flexWrap: 'wrap', gap: 6, paddingHorizontal: 2 },
  padRow: { flexDirection: 'row', gap: 5 },
  kitTitle: { color: '#F5EDE3' },
  pad: { flex: 1, minWidth: MIN_TOUCH_SIZE, minHeight: 72, borderRadius: 9, borderCurve: 'continuous', borderWidth: 1,
    paddingTop: 3, paddingBottom: 5, paddingHorizontal: 3, justifyContent: 'center', alignItems: 'center' },
  padArtwork: { width: '100%', alignItems: 'center', justifyContent: 'center' },
  pieceImage: { width: '100%' },
  pieceImageStruck: { transform: [{ scale: 0.92 }] },
  padLamp: { position: 'absolute', top: 5, right: 5, width: 6, height: 6, borderRadius: 3,
    borderWidth: 1, borderColor: '#81919C', backgroundColor: '#202D36' },
  padLampPlaced: { borderColor: '#80DBC0', backgroundColor: '#80DBC0' },
  padLabel: { textAlign: 'center', fontSize: 12, fontWeight: '700', color: '#EAE9E2' },
  compactPadLabel: { includeFontPadding: false, lineHeight: 15 },
  padLabelSelected: { color: '#F0DFFF' },
  selectedRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 7, minHeight: 44 },
  selectedText: { flexGrow: 1, flexShrink: 1, flexBasis: 130, minWidth: 0, gap: 2, paddingHorizontal: 2 },
  selectedActions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 6, flexGrow: 1 },
  sampleName: { fontSize: 12, fontWeight: '700' },
  matrix: { flexDirection: 'row', gap: 5 },
  matrixBody: { flex: 1, minWidth: 0 },
  intensity: { paddingTop: StyleSheet.hairlineWidth },
  intensityCell: { height: GRID_ROW_HEIGHT, justifyContent: 'center', alignItems: 'flex-end' },
  cells: { borderRadius: 8, borderCurve: 'continuous', borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  cellsRow: { flexDirection: 'row' },
  cell: { flex: 1, minWidth: MIN_TOUCH_SIZE, height: GRID_ROW_HEIGHT, justifyContent: 'center', alignItems: 'center', borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 2 },
  cellMark: { fontSize: 12, fontWeight: '800' },
  complexity: { flexDirection: 'row', paddingTop: 4 },
  axisLabel: { fontSize: 10, lineHeight: 14, fontWeight: '700', includeFontPadding: false },
  complexityLabel: { flex: 1, minWidth: 0, textAlign: 'center' },
  axisTitle: { fontSize: 11, lineHeight: 15, textAlign: 'right', paddingTop: 5, fontWeight: '600' },
});
