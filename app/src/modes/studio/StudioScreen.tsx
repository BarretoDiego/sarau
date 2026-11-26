import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import { AppState, Pressable, ScrollView, StyleSheet, Text, View, useColorScheme } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Canvas, Group, Line, Path, Rect, RoundedRect, Skia, vec } from '@shopify/react-native-skia';
import { useAnimatedReaction, useDerivedValue, useFrameCallback, useSharedValue, type SharedValue } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { useSharedTempo } from '../../config/settings';
import { formatTempo } from '../../config/tempo';
import { hashSeed, seededRandom } from '../../engine/demo-peaks';
import { useRouter } from '../../nav/router';
import { InstrumentTakeCard } from '../instruments/InstrumentsScreen';
import { ControlButton, Fader } from '../../ui/controls';
import { RecordButton } from '../../ui/record-button';
import { usePaletteFor } from '../../ui/cover';
import { SarauIcon } from '../../ui/icons';
import { useFormFactor } from '../../ui/layout';
import { Screen, TopBar } from '../../ui/screen';
import { Sheet } from '../../ui/sheet';
import { LibraryPanel, LibrarySheet, type PickTarget } from '../../ui/library-panel';
import type { LibraryTrack } from '../../library/types';
import { alpha } from '../../vendor/vitrola/ambient';
import { usePalette } from '../../vendor/vitrola/primitives';
import { BEATS_PER_BAR, PREVIEW_BARS, PREVIEW_BEATS, beatAtRulerPosition, formatPreviewBeat, shiftPreviewBar } from './preview-position';

type Clip = { start: number; length: number };
type Track = { name: string; color: string; clips: Clip[]; kind: 'MIDI' | 'Áudio' };
type Selection = { track: number; clip?: number };

const INITIAL_LEVEL = 0.75;
const LANE_HEIGHT = 50;
const RULER_HEIGHT = 44;
const TRACKS: Track[] = [
  { name: 'Bateria', color: '#E3A06F', kind: 'MIDI', clips: [{ start: 0, length: 8 }, { start: 8, length: 8 }, { start: 16, length: 8 }, { start: 24, length: 8 }] },
  { name: 'Baixo', color: '#86CC99', kind: 'MIDI', clips: [{ start: 4, length: 4 }, { start: 8, length: 8 }, { start: 16, length: 8 }, { start: 24, length: 6 }] },
  { name: 'Rhodes', color: '#9EAAEF', kind: 'MIDI', clips: [{ start: 0, length: 8 }, { start: 8, length: 8 }, { start: 20, length: 8 }] },
  { name: 'Voz', color: '#D997B9', kind: 'Áudio', clips: [{ start: 8, length: 5 }, { start: 16, length: 7 }, { start: 25, length: 5 }] },
  { name: 'Pads', color: '#9EC7D6', kind: 'MIDI', clips: [{ start: 12, length: 4 }, { start: 16, length: 8 }, { start: 24, length: 8 }] },
  { name: 'FX', color: '#CBADDE', kind: 'Áudio', clips: [{ start: 6, length: 2 }, { start: 14, length: 2 }, { start: 22, length: 2 }, { start: 30, length: 2 }] },
];

export function StudioScreen() {
  const theme = usePalette();
  const palette = usePaletteFor('projeto-demo-sarau');
  const { route } = useRouter();
  const insets = useSafeAreaInsets();
  const { width, height } = useFormFactor();
  const availableWidth = width - insets.left - insets.right;
  const wide = availableWidth >= 760;
  const short = height < 490;
  const compact = short || availableWidth < 410;
  const [playing, setPlaying] = useState(false);
  const [selection, setSelection] = useState<Selection>({ track: 0 });
  const [showMixer, setShowMixer] = useState(false);
  const [levels, setLevels] = useState(() => TRACKS.map(() => INITIAL_LEVEL));
  const [resetCount, setResetCount] = useState(0);
  const [importOpen, setImportOpen] = useState(false);
  const [imported, setImported] = useState<Record<number, LibraryTrack[]>>({});
  const playhead = useSharedValue(0);
  // Andamento comum do Sarau (Ajustes; o mesmo de Pads, Instrumentos e Código).
  const [bpm] = useSharedTempo();
  const tempo = useSharedValue(bpm);
  useEffect(() => { tempo.value = bpm; }, [tempo, bpm]);
  const selectedTrack = TRACKS[selection.track];
  const selectedClip = selection.clip === undefined ? null : selectedTrack.clips[selection.clip];
  const selectedDetail = selectedClip
    ? `Compassos ${selectedClip.start + 1}–${selectedClip.start + selectedClip.length}`
    : `${selectedTrack.clips.length} clipes`;
  const tick = useFrameCallback(frame => {
    const dt = Math.min(64, frame.timeSincePreviousFrame ?? 0) / 1000;
    playhead.value = (playhead.value + dt * tempo.value / 60) % PREVIEW_BEATS;
  }, false);

  useEffect(() => {
    tick.setActive(playing && route === 'studio');
    return () => tick.setActive(false);
  }, [tick, playing, route]);
  useEffect(() => {
    if (route !== 'studio') {
      setPlaying(false);
      setShowMixer(false);
      setImportOpen(false);
      return;
    }
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'inactive' || state === 'background') setPlaying(false);
    });
    return () => subscription.remove();
  }, [route]);

  const frame = [styles.frame, { backgroundColor: theme.surface, borderColor: theme.border }];
  const summary = (
    <View style={styles.selection}>
      <View style={[styles.selectionSwatch, { backgroundColor: selectedTrack.color }]} />
      <View style={styles.flex}>
        <Text style={[styles.title, { color: theme.ink }]}>{selectedTrack.name}</Text>
        <Text style={[styles.meta, { color: theme.muted }]}>{selectedTrack.kind} · {selectedDetail}</Text>
        {imported[selection.track]?.length ? (
          <Text style={[styles.meta, { color: theme.ink }]} numberOfLines={2}>
            Importado: {imported[selection.track].map(item => item.title).join(', ')}
          </Text>
        ) : null}
      </View>
      <ControlButton label={`Importar som para a faixa ${selectedTrack.name}`} icon="plus" text={compact ? undefined : 'Importar'}
        onPress={() => setImportOpen(true)} />
    </View>
  );
  const importTargets: PickTarget[] = [{ id: String(selection.track), label: 'Usar', accessibilityLabel: `Importar para a faixa ${selectedTrack.name}`, color: selectedTrack.color }];
  const mixer = <PreviewMixer levels={levels} selected={selection.track} onLevelChange={(track, value) =>
    setLevels(current => current.map((previous, index) => index === track ? value : previous))} />;

  return (
    <Screen palette={palette} glowHeight={210}>
      <TopBar title="Estúdio" subtitle={short ? `Projeto de exemplo · ${formatTempo(bpm)} · 4/4` : 'Projeto de exemplo'} compact={short} right={
        <View style={styles.controls}>
          {short ? <PositionReadout position={playhead} /> : null}
          <RecordButton label="estudio" compact={short} />
          <ControlButton label="Voltar ao início da prévia" icon="refresh" onPress={() => {
            playhead.value = 0;
            setResetCount(current => current + 1);
          }} />
          <ControlButton label={playing ? 'Pausar prévia visual' : 'Iniciar prévia visual'} icon={playing ? 'pause' : 'play'}
            text={compact ? undefined : playing ? 'Pausar' : 'Prévia'} active={playing} primary={!playing}
            onPress={() => setPlaying(value => !value)} />
        </View>
      } />
      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={[styles.content,
        { paddingLeft: insets.left + 10, paddingRight: insets.right + 10, paddingBottom: insets.bottom + 14 }]}>
        {!short ? <View style={[styles.transport, { backgroundColor: theme.surface, borderColor: theme.border }]}>
          <PositionReadout position={playhead} />
          <Text style={[styles.tempo, { color: theme.ink }]}>{formatTempo(bpm)}</Text>
          <Text style={[styles.meta, { color: theme.muted }]}>4/4</Text>
          <Text style={[styles.previewLabel, { color: theme.muted }]}>Prévia sem áudio</Text>
        </View> : null}
        <InstrumentTakeCard />
        <View style={[styles.body, wide && styles.bodyWide]}>
          <View style={[frame, wide && styles.flex]}>
            <View style={[styles.timelineHeader, { borderColor: theme.border }]}>
              <View style={styles.flex}>
                <Text accessibilityRole="header" style={[styles.title, { color: theme.ink }]}>Arranjo</Text>
                <Text style={[styles.meta, { color: theme.muted }]}>{PREVIEW_BARS} compassos{short ? ' · Prévia sem áudio' : ''}</Text>
              </View>
              {!wide ? <ControlButton label="Mixer da prévia" icon="mixer" onPress={() => setShowMixer(true)} /> : null}
            </View>
            <Timeline playhead={playhead} playing={playing && route === 'studio'} resetCount={resetCount} selection={selection}
              onSelect={setSelection} levels={levels} wide={wide} />
            {!wide ? <View style={[styles.summaryFooter, { borderColor: theme.border }]}>{summary}</View> : null}
          </View>
          {wide ? (
            <View style={styles.inspector}>
              <View style={frame}>{summary}</View>
              <View style={frame}>
                <Pressable accessibilityRole="button" accessibilityLabel="Mixer da prévia" accessibilityState={{ expanded: showMixer }}
                  onPress={() => setShowMixer(value => !value)}
                  style={({ pressed }) => [styles.mixerHeader, pressed && { backgroundColor: theme.elevated }]}>
                  <SarauIcon name="mixer" size={17} color={theme.accent} />
                  <Text style={[styles.mixerTitle, { color: theme.ink }]}>Mixer da prévia</Text>
                  <SarauIcon name={showMixer ? 'chevronUp' : 'chevronDown'} size={16} color={theme.muted} />
                </Pressable>
                {showMixer ? mixer : null}
              </View>
            </View>
          ) : null}
        </View>
      </ScrollView>
      {route === 'studio' && importOpen ? (
        <LibrarySheet visible onClose={() => setImportOpen(false)} title={`Importar para ${selectedTrack.name}`}>
          <LibraryPanel mode="studio" targets={importTargets} onPick={(track, target) => {
            const index = Number(target);
            setImported(current => ({ ...current, [index]: [...(current[index] ?? []).filter(item => item.id !== track.id), track] }));
            setImportOpen(false);
          }} />
        </LibrarySheet>
      ) : null}
      {!wide && route === 'studio' && showMixer ? (
        <Sheet visible title="Mixer da prévia" onClose={() => setShowMixer(false)} heightRatio={short ? 0.87 : 0.72}>
          <ScrollView>{mixer}</ScrollView>
        </Sheet>
      ) : null}
    </Screen>
  );
}

function PreviewMixer({ levels, selected, onLevelChange }: {
  levels: number[]; selected: number; onLevelChange: (track: number, value: number) => void;
}) {
  const theme = usePalette();
  return (
    <View style={styles.channelList}>
      <Text style={[styles.mixerCaption, { color: theme.muted }]}>Níveis visuais dos clipes</Text>
      {TRACKS.map((track, index) => {
        const percent = `${Math.round(levels[index] * 100)} %`;
        return (
          <View key={track.name} style={[styles.channel, { borderColor: theme.border }]}>
            <View style={styles.channelLabel}>
              <View style={[styles.trackDot, { backgroundColor: track.color }]} />
              <Text style={[styles.trackName, { color: index === selected ? theme.accent : theme.ink }]}>{track.name}</Text>
              <Text style={[styles.meta, styles.channelValue, { color: theme.muted }]}>{percent}</Text>
            </View>
            <Fader label={`Nível visual de ${track.name}`} value={levels[index]} valueText={percent}
              orientation="horizontal" color={track.color} onChange={value => onLevelChange(index, value)} />
          </View>
        );
      })}
    </View>
  );
}

function usePreviewBeat(position: SharedValue<number>) {
  const [beat, setBeat] = useState(0);
  useAnimatedReaction(() => Math.floor(position.value), (next, previous) => {
    if (next !== previous) scheduleOnRN(setBeat, next);
  });
  return beat;
}

function PositionReadout({ position }: { position: SharedValue<number> }) {
  const theme = usePalette();
  const label = formatPreviewBeat(usePreviewBeat(position));
  return <Text accessibilityLabel={`Compasso e tempo ${label}`} style={[styles.position, { color: theme.accent }]}>{label}</Text>;
}

function Timeline({ playhead, playing, resetCount, selection, onSelect, levels, wide }: {
  playhead: SharedValue<number>; playing: boolean; resetCount: number; selection: Selection;
  onSelect: (selection: Selection) => void; levels: number[]; wide: boolean;
}) {
  const theme = usePalette();
  const light = useColorScheme() === 'light';
  const [viewport, setViewport] = useState(0);
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const offset = useRef(0);
  const manualScroll = useRef(false);
  const barWidth = Math.max(wide ? 16 : 19, viewport / PREVIEW_BARS);
  const width = barWidth * PREVIEW_BARS;
  const height = RULER_HEIGHT + TRACKS.length * LANE_HEIGHT;
  const x = useDerivedValue(() => Math.min(width - 1, (playhead.value * barWidth) / BEATS_PER_BAR));
  const headStart = useDerivedValue(() => vec(x.value, 0));
  const headEnd = useDerivedValue(() => vec(x.value, height));
  const grid = light ? '#D9D7E8' : '#384153';

  const revealBeat = useCallback((beat: number) => {
    if (viewport <= 0 || width <= viewport) return;
    const position = beat * barWidth / BEATS_PER_BAR;
    if (position >= offset.current && position < offset.current + viewport) return;
    const nextOffset = Math.min(width - viewport, Math.floor(position / viewport) * viewport);
    offset.current = nextOffset;
    scroll.current?.scrollTo({ x: nextOffset, animated: false });
  }, [barWidth, viewport, width]);
  const seek = (beat: number) => {
    manualScroll.current = false;
    playhead.value = beat;
    revealBeat(beat);
  };
  const followBeat = useCallback((beat: number) => {
    if (!manualScroll.current) revealBeat(beat);
  }, [revealBeat]);

  useEffect(() => {
    manualScroll.current = false;
    offset.current = 0;
    scroll.current?.scrollTo({ x: 0, animated: false });
  }, [resetCount]);
  useEffect(() => {
    if (!playing) return;
    manualScroll.current = false;
    revealBeat(playhead.value);
  }, [playhead, playing, revealBeat]);
  useAnimatedReaction(() => playing ? Math.floor(playhead.value) : -1, (next, previous) => {
    if (next >= 0 && next !== previous) scheduleOnRN(followBeat, next);
  });

  const clipPaths = useMemo(() => TRACKS.map(track => {
    const rand = seededRandom(hashSeed(track.name));
    const shapes = Skia.PathBuilder.Make();
    for (const clip of track.clips) {
      const steps = clip.length * (track.kind === 'Áudio' ? 6 : 4);
      const step = clip.length * barWidth / steps;
      const x = clip.start * barWidth;
      for (let index = 0; index < steps; index++) {
        const left = x + index * step + 2;
        if (index === 0 || left >= x + clip.length * barWidth - 4) continue;
        if (track.kind === 'Áudio') {
          const crest = 2 + rand() * 9;
          shapes.addRect({ x: left, y: LANE_HEIGHT / 2 - crest, width: Math.max(0.65, step * 0.5), height: crest * 2 });
        } else if (rand() > 0.36) {
          shapes.addRect({ x: left, y: 14 + Math.floor(rand() * 5) * 5, width: Math.max(1, step * 0.7), height: 2 });
        }
      }
    }
    return shapes.detach();
  }), [barWidth]);

  return (
    <View style={styles.timeline}>
      <View style={[styles.trackHeaders, { width: wide ? 114 : 94, borderColor: theme.border }]}>
        <View style={[styles.trackRuler, { backgroundColor: theme.elevated }]}>
          <Text style={[styles.meta, { color: theme.muted }]}>Faixas</Text>
        </View>
        {TRACKS.map((track, index) => (
          <Pressable key={track.name} accessibilityRole="button" accessibilityLabel={`Faixa ${track.name}, ${track.kind}`}
            accessibilityState={{ selected: index === selection.track }} onPress={() => onSelect({ track: index })}
            style={({ pressed }) => [styles.trackHeader, { borderColor: theme.border,
              backgroundColor: index === selection.track || pressed ? theme.elevated : theme.surface }]}>
            {index === selection.track ? <View style={[styles.trackSelection, { backgroundColor: theme.accent }]} /> : null}
            <View style={[styles.trackDot, { backgroundColor: track.color }]} />
            <View style={styles.flex}>
              <Text style={[styles.trackName, { color: theme.ink }]} numberOfLines={1} maxFontSizeMultiplier={1.5}>{track.name}</Text>
              <Text style={[styles.trackKind, { color: theme.muted }]} numberOfLines={1} maxFontSizeMultiplier={1.5}>{track.kind}</Text>
            </View>
          </Pressable>
        ))}
      </View>
      <View style={styles.flex} onLayout={event => setViewport(event.nativeEvent.layout.width)}>
        <ScrollView ref={scroll} horizontal nestedScrollEnabled showsHorizontalScrollIndicator
          onScrollBeginDrag={() => { manualScroll.current = true; }}
          onScroll={event => { offset.current = event.nativeEvent.contentOffset.x; }} scrollEventThrottle={32}
          accessibilityLabel="Compassos do arranjo" style={styles.timelineScroller}>
          <View style={{ width, height }}>
            <Canvas style={StyleSheet.absoluteFill} pointerEvents="none" importantForAccessibility="no-hide-descendants">
              <Rect x={0} y={0} width={width} height={height} color={theme.background} />
              <Rect x={0} y={0} width={width} height={RULER_HEIGHT} color={theme.elevated} />
              <Rect x={0} y={RULER_HEIGHT + LANE_HEIGHT * selection.track} width={width} height={LANE_HEIGHT} color={theme.elevated} />
              {Array.from({ length: PREVIEW_BARS + 1 }, (_, bar) => (
                <Line key={bar} p1={vec(bar * barWidth, 0)} p2={vec(bar * barWidth, height)} color={grid}
                  strokeWidth={StyleSheet.hairlineWidth} opacity={bar % 4 === 0 ? 0.95 : 0.55} />
              ))}
              {TRACKS.map((track, index) => (
                <Group key={track.name} transform={[{ translateY: RULER_HEIGHT + index * LANE_HEIGHT }]}>
                  <Line p1={vec(0, 0)} p2={vec(width, 0)} color={grid} strokeWidth={StyleSheet.hairlineWidth} />
                  {track.clips.map((clip, clipIndex) => {
                    const active = selection.track === index && selection.clip === clipIndex;
                    const left = clip.start * barWidth + 2;
                    const clipWidth = clip.length * barWidth - 4;
                    return (
                      <Group key={clip.start}>
                        <RoundedRect x={left} y={5} width={clipWidth} height={LANE_HEIGHT - 10} r={5}
                          color={track.color} opacity={(index === selection.track ? 0.18 : 0.10) + levels[index] * 0.2} />
                        <Rect x={left + 4} y={8} width={clipWidth - 8} height={1} color={track.color} opacity={0.35 + levels[index] * 0.45} />
                        {active ? <RoundedRect x={left} y={5} width={clipWidth} height={LANE_HEIGHT - 10} r={5}
                          color={theme.accent} style="stroke" strokeWidth={1.4} /> : null}
                      </Group>
                    );
                  })}
                  <Path path={clipPaths[index]} color={track.color} opacity={0.22 + levels[index] * 0.76} />
                </Group>
              ))}
              <Line p1={headStart} p2={headEnd} color={theme.accent} strokeWidth={1.5} />
            </Canvas>
            <TimelineRuler playhead={playhead} width={width} barWidth={barWidth} onSeek={seek} />
            {TRACKS.map((track, trackIndex) => track.clips.map((clip, clipIndex) => (
              <Pressable key={`${track.name}-${clip.start}`} accessibilityRole="button"
                accessibilityLabel={`Clipe de ${track.name}, compassos ${clip.start + 1} a ${clip.start + clip.length}`}
                accessibilityHint="Seleciona o clipe e vai para seu início"
                accessibilityState={{ selected: selection.track === trackIndex && selection.clip === clipIndex }}
                onPress={() => {
                  onSelect({ track: trackIndex, clip: clipIndex });
                  seek(clip.start * BEATS_PER_BAR);
                }}
                style={({ pressed }) => [styles.clipTarget, {
                  left: clip.start * barWidth + 2, top: RULER_HEIGHT + trackIndex * LANE_HEIGHT + 3,
                  width: clip.length * barWidth - 4, backgroundColor: pressed ? alpha(theme.accentSoft, 0.4) : 'transparent',
                }]} />
            )))}
          </View>
        </ScrollView>
      </View>
    </View>
  );
}

function TimelineRuler({ playhead, barWidth, width, onSeek }: {
  playhead: SharedValue<number>; barWidth: number; width: number; onSeek: (beat: number) => void;
}) {
  const theme = usePalette();
  const beat = usePreviewBeat(playhead);
  return (
    <Pressable accessibilityRole="adjustable" accessibilityLabel="Posição da prévia"
      accessibilityValue={{ text: formatPreviewBeat(beat) }}
      accessibilityActions={[{ name: 'increment', label: 'Avançar um compasso' }, { name: 'decrement', label: 'Voltar um compasso' }]}
      onAccessibilityAction={({ nativeEvent: { actionName } }) => {
        if (actionName !== 'increment' && actionName !== 'decrement') return;
        onSeek(shiftPreviewBar(Math.floor(playhead.value), actionName === 'increment' ? 1 : -1));
      }}
      onPress={({ nativeEvent }) => onSeek(beatAtRulerPosition(nativeEvent.locationX, barWidth))}
      style={[styles.seek, { width }]}>
      <View pointerEvents="none" importantForAccessibility="no-hide-descendants">
        {Array.from({ length: PREVIEW_BARS / 4 }, (_, index) => (
          <Text accessible={false} key={index} style={[styles.rulerLabel,
            { left: index * barWidth * 4 + 7, color: theme.muted }]}>{index * 4 + 1}</Text>
        ))}
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  controls: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  content: { paddingTop: 8, gap: 9 },
  transport: { minHeight: 40, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12,
    paddingVertical: 7, borderRadius: 9, borderWidth: StyleSheet.hairlineWidth },
  tempo: { fontSize: 13, fontWeight: '700', fontVariant: ['tabular-nums'] },
  meta: { fontSize: 12, fontWeight: '500' },
  previewLabel: { flex: 1, textAlign: 'right', fontSize: 12 },
  position: { minWidth: 42, fontSize: 17, fontWeight: '700', fontVariant: ['tabular-nums'] },
  title: { fontSize: 15, fontWeight: '700', letterSpacing: -0.25 },
  body: { gap: 9 },
  bodyWide: { flexDirection: 'row', alignItems: 'flex-start' },
  frame: { borderRadius: 11, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  timelineHeader: { minHeight: 44, flexDirection: 'row', alignItems: 'center', paddingVertical: 5,
    paddingHorizontal: 11, gap: 8, borderBottomWidth: StyleSheet.hairlineWidth },
  timeline: { flexDirection: 'row' },
  timelineScroller: { flexGrow: 0 },
  trackHeaders: { borderRightWidth: StyleSheet.hairlineWidth },
  trackRuler: { height: RULER_HEIGHT, justifyContent: 'center', paddingHorizontal: 9 },
  trackHeader: { height: LANE_HEIGHT, borderTopWidth: StyleSheet.hairlineWidth, flexDirection: 'row',
    alignItems: 'center', paddingHorizontal: 9, gap: 7 },
  trackSelection: { position: 'absolute', left: 0, top: 7, bottom: 7, width: 2, borderRadius: 1 },
  trackDot: { width: 6, height: 6, borderRadius: 3 },
  trackName: { fontSize: 12, fontWeight: '700' },
  trackKind: { fontSize: 10 },
  seek: { position: 'absolute', top: 0, left: 0, height: RULER_HEIGHT },
  rulerLabel: { position: 'absolute', top: 14, fontSize: 11, fontWeight: '600', fontVariant: ['tabular-nums'] },
  clipTarget: { position: 'absolute', height: LANE_HEIGHT - 6, borderRadius: 5 },
  inspector: { width: 214, gap: 8 },
  summaryFooter: { borderTopWidth: StyleSheet.hairlineWidth },
  selection: { minHeight: 55, paddingHorizontal: 11, paddingVertical: 6, flexDirection: 'row', alignItems: 'center', gap: 9 },
  selectionSwatch: { width: 4, height: 29, borderRadius: 2 },
  mixerHeader: { minHeight: 46, paddingHorizontal: 10, flexDirection: 'row', gap: 8, alignItems: 'center' },
  mixerTitle: { flex: 1, fontSize: 13, fontWeight: '700' },
  channelList: { paddingHorizontal: 9 },
  mixerCaption: { paddingHorizontal: 3, paddingVertical: 6, fontSize: 12 },
  channel: { paddingTop: 6, borderTopWidth: StyleSheet.hairlineWidth },
  channelLabel: { flexDirection: 'row', gap: 6, alignItems: 'center' },
  channelValue: { flex: 1, textAlign: 'right', fontVariant: ['tabular-nums'] },
});
