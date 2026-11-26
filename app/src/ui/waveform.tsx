import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, StyleSheet, Text, View, useColorScheme, type LayoutChangeEvent } from 'react-native';
import { Canvas, Group, LinearGradient, Path, Rect, Skia, vec, type SkPath, type SkPathBuilder } from '@shopify/react-native-skia';
import { GestureDetector, usePanGesture } from 'react-native-gesture-handler';
import { useDerivedValue, type SharedValue } from 'react-native-reanimated';
import { useEngine } from '../engine';
import type { BandPeaks, DeckIndex } from '../engine/types';
import { useRouter } from '../nav/router';
import { alpha } from '../vendor/vitrola/ambient';
import { usePalette } from '../vendor/vitrola/primitives';
import { useScratchGesture } from './scratch-gesture';

/** Cores das 3 bandas (graves/médios/agudos), legíveis sobre fundo opaco nos dois temas. */
export function bandColors(scheme: 'dark' | 'light') {
  return scheme === 'dark'
    ? { low: '#649BB9', mid: '#E7A878', high: '#E7EDF2', playhead: '#EDF4F7', bg: '#11161D' }
    : { low: '#296491', mid: '#AA592C', high: '#332B33', playhead: '#171D24', bg: '#F1F3F6' };
}

/** Caminhos de barras espelhadas para cada banda, `pxPerSec` pixels por segundo de áudio. */
export function buildBandPaths(peaks: BandPeaks, pxPerSec: number, height: number, stride = 1): { low: SkPath; mid: SkPath; high: SkPath; width: number } {
  const low = Skia.PathBuilder.Make();
  const mid = Skia.PathBuilder.Make();
  const high = Skia.PathBuilder.Make();
  const half = height / 2;
  const step = pxPerSec / peaks.rate;
  const bar = Math.max(0.7, step * stride * 0.88);
  const add = (path: SkPathBuilder, x: number, v: number, scale: number) => {
    const h = Math.max(0.25, v * half * scale);
    path.addRect({ x, y: half - h, width: bar, height: h * 2 });
  };
  for (let i = 0; i < peaks.low.length; i += stride) {
    const x = i * step;
    let bass = 0;
    let middle = 0;
    let treble = 0;
    for (let j = i; j < Math.min(i + stride, peaks.low.length); j++) {
      bass = Math.max(bass, peaks.low[j]);
      middle = Math.max(middle, peaks.mid[j]);
      treble = Math.max(treble, peaks.high[j]);
    }
    add(low, x, bass, 1);
    add(mid, x, middle, 0.72);
    add(high, x, treble, 0.42);
  }
  return { low: low.detach(), mid: mid.detach(), high: high.detach(), width: peaks.low.length * step };
}

/**
 * Waveform rolante de 3 bandas (Skia). O playhead fica fixo no centro e a forma de onda corre por baixo,
 * movida por um valor compartilhado (sem re-render do React a 60 Hz). Superfície opaca (nunca vidro).
 */
export const ScrollingWaveform = memo(function ScrollingWaveform({ deck, loaded, peaks, position, height, pxPerSec = 70, accent, label, loop, cues, ended }: {
  deck: DeckIndex;
  loaded: boolean;
  peaks?: BandPeaks;
  position: SharedValue<number>;
  height: number;
  pxPerSec?: number;
  /** Cor do deck (marcadores e borda). */
  accent: string;
  label: string;
  loop?: { startSecs: number; endSecs: number } | null;
  cues?: (number | null)[];
  /** A faixa tocou até o fim: o final costuma ser silêncio, então a tela diz isso em vez de uma linha reta. */
  ended?: boolean;
}) {
  const scheme = useColorScheme() === 'light' ? 'light' : 'dark';
  const colors = bandColors(scheme);
  const theme = usePalette();
  const [width, setWidth] = useState(0);
  const { route } = useRouter();
  const engine = useEngine();
  const scratch = useScratchGesture(deck);
  const [scratching, setScratching] = useState(false);
  const originX = useRef(0);
  const previousX = useRef<number | null>(null);
  const enabled = loaded && route === 'dj';
  const finish = useCallback(() => {
    previousX.current = null;
    scratch.end();
    setScratching(false);
  }, [scratch]);
  useEffect(() => {
    finish();
  }, [enabled, width, height, pxPerSec, finish]);
  useEffect(() => {
    if (!enabled) return;
    const subscription = AppState.addEventListener('change', state => {
      if (state !== 'active') finish();
    });
    return () => subscription.remove();
  }, [enabled, finish]);

  const gesture = usePanGesture({
    enabled,
    runOnJS: true,
    maxPointers: 1,
    activeOffsetX: [-4, 4],
    failOffsetY: [-7, 7],
    shouldCancelWhenOutside: false,
    onBegin: ({ x }) => { originX.current = x; },
    onActivate: () => {
      if (!enabled || !scratch.start()) return;
      previousX.current = originX.current;
      setScratching(true);
    },
    onUpdate: ({ x }) => {
      if (previousX.current === null) return;
      // Pulling the waveform right brings an earlier part of the track under the playhead.
      const delta = previousX.current - x;
      previousX.current = x;
      scratch.move(delta / pxPerSec);
    },
    onFinalize: finish,
  });
  const paths = useMemo(() => (peaks ? buildBandPaths(peaks, pxPerSec, height - 8, Math.max(1, Math.floor(peaks.rate / pxPerSec))) : null), [peaks, pxPerSec, height]);
  const transform = useDerivedValue(() => [{ translateX: width / 2 - position.value * pxPerSec }, { translateY: 4 }]);
  const ruler = useDerivedValue(() => {
    const origin = (width / 2 - position.value * pxPerSec) % pxPerSec;
    return [{ translateX: origin > 0 ? origin - pxPerSec : origin }];
  });
  const ticks = useMemo(() => Array.from({ length: Math.ceil(width / pxPerSec) + 2 }, (_, i) => i * pxPerSec), [width, pxPerSec]);
  const onLayout = (e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width);

  return (
    <GestureDetector gesture={gesture} touchAction="pan-y">
      <View onLayout={onLayout} accessibilityLabel={label} accessible accessibilityRole="adjustable"
        accessibilityState={{ disabled: !enabled }}
        accessibilityValue={ended ? { text: 'Fim da faixa' } : undefined}
        accessibilityHint={enabled ? 'Arraste horizontalmente para fazer scratch. Use Ajustar para avançar ou voltar um segundo.' : undefined}
        accessibilityActions={enabled ? [{ name: 'increment', label: 'Avançar um segundo' }, { name: 'decrement', label: 'Voltar um segundo' }] : undefined}
        onAccessibilityAction={({ nativeEvent: { actionName } }) => {
          if (!enabled || actionName !== 'increment' && actionName !== 'decrement') return;
          const track = engine.getSnapshot().decks[deck];
          if (track?.loaded) engine.seek(deck, Math.max(0, Math.min(track.durationSecs, track.positionSecs + (actionName === 'increment' ? 1 : -1))));
        }}
        style={[styles.box, { height, backgroundColor: colors.bg, borderColor: scratching ? accent : theme.border }]}>
        {width > 0 ? (
          <Canvas pointerEvents="none" style={StyleSheet.absoluteFill}>
            <Rect x={0} y={height / 2} width={width} height={0.65} color={theme.border} opacity={paths ? 0.56 : 0.37} />
            {paths ? (
              <Group transform={ruler}>
                {ticks.map(x => (
                  <Group key={x}>
                    <Rect x={x} y={0} width={0.75} height={height} color={theme.border} opacity={0.38} />
                    <Rect x={x + pxPerSec / 2} y={height - 5} width={0.75} height={5} color={theme.border} opacity={0.68} />
                  </Group>
                ))}
              </Group>
            ) : null}
            {paths ? <Group transform={transform}>
              {loop ? <Rect x={loop.startSecs * pxPerSec} y={-4} width={(loop.endSecs - loop.startSecs) * pxPerSec} height={height} color={accent} opacity={0.22} /> : null}
              <Path path={paths.low} color={colors.low} />
              <Path path={paths.mid} color={colors.mid} />
              <Path path={paths.high} color={colors.high} />
              {(cues ?? []).map((cue, i) => (cue === null ? null : <Rect key={i} x={cue * pxPerSec} y={-4} width={2} height={height} color={accent} />))}
            </Group> : null}
            {paths ? (
              <Rect x={0} y={0} width={width} height={height}>
                <LinearGradient start={vec(0, 0)} end={vec(width, 0)} colors={[colors.bg, `${colors.bg}00`, `${colors.bg}00`, colors.bg]}
                  positions={[0, 0.07, 0.93, 1]} />
              </Rect>
            ) : null}
            <Rect x={width / 2 - 0.65} y={0} width={1.3} height={height}
              color={scratching ? accent : paths ? colors.playhead : accent} opacity={paths || scratching ? 0.91 : 0.28} />
            {paths ? <Rect x={width / 2 - 3} y={0} width={6} height={2.5} color={accent} /> : null}
          </Canvas>
        ) : null}
        {scratching || loaded && (!paths || ended) ? (
          <View pointerEvents="none" importantForAccessibility="no-hide-descendants"
            style={[styles.interaction, { backgroundColor: alpha(colors.bg, 0.94) }]}>
            <Text style={[styles.interactionText, { color: scratching ? accent : theme.muted }]} maxFontSizeMultiplier={1.25}>
              {scratching ? 'Scratch' : !paths ? 'Sem forma de onda' : 'Fim da faixa · PLAY recomeça'}
            </Text>
          </View>
        ) : null}
      </View>
    </GestureDetector>
  );
});

/** Visão geral da faixa inteira com o progresso (iPad). */
export const WaveformOverview = memo(function WaveformOverview({ peaks, position, duration, height, accent, label }: {
  peaks?: BandPeaks;
  position: SharedValue<number>;
  duration: SharedValue<number>;
  height: number;
  accent: string;
  label: string;
}) {
  const scheme = useColorScheme() === 'light' ? 'light' : 'dark';
  const colors = bandColors(scheme);
  const [width, setWidth] = useState(0);
  const total = peaks ? peaks.low.length / peaks.rate : 1;
  const paths = useMemo(() => (peaks && width > 0 ? buildBandPaths(peaks, width / total, height, Math.max(1, Math.floor(peaks.low.length / width))) : null), [peaks, width, total, height]);
  const playheadX = useDerivedValue(() => (duration.value > 0 ? (position.value / duration.value) * width : 0));
  const played = useDerivedValue(() => Math.max(0, playheadX.value));
  return (
    <View accessible accessibilityLabel={label} onLayout={e => setWidth(e.nativeEvent.layout.width)} style={[styles.overview, { height, backgroundColor: colors.bg }]}>
      {paths ? (
        <Canvas style={StyleSheet.absoluteFill}>
          <Path path={paths.low} color={colors.low} opacity={0.85} />
          <Path path={paths.mid} color={colors.mid} opacity={0.85} />
          <Path path={paths.high} color={colors.high} opacity={0.85} />
          <Rect x={0} y={0} width={played} height={height} color={colors.bg} opacity={0.45} />
          <Rect x={playheadX} y={0} width={2} height={height} color={accent} />
        </Canvas>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  box: { overflow: 'hidden', borderRadius: 8, borderCurve: 'continuous', borderWidth: StyleSheet.hairlineWidth },
  overview: { overflow: 'hidden', borderRadius: 6, borderCurve: 'continuous' },
  interaction: { position: 'absolute', top: 4, right: 4, paddingVertical: 3, paddingHorizontal: 5, borderRadius: 4 },
  interactionText: { fontSize: 10, fontWeight: '700', includeFontPadding: false },
});
