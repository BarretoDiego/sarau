import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, StyleSheet, Text, View } from 'react-native';
import { GestureDetector, GestureStateManager, useManualGesture } from 'react-native-gesture-handler';
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withSpring } from 'react-native-reanimated';
import { Canvas, Circle, Group, Line, LinearGradient, RadialGradient, SweepGradient, vec } from '@shopify/react-native-skia';
import type { DeckIndex } from '../engine/types';
import type { DeckMotion } from '../engine';
import { useEngine } from '../engine';
import { useRouter } from '../nav/router';
import { alpha } from '../vendor/vitrola/ambient';
import { hapticLight } from '../vendor/vitrola/haptics';
import { Cover } from './cover';
import { useScratchGesture } from './scratch-gesture';

/** 33⅓ rpm: rotações por segundo de áudio. */
const RPS = 100 / 3 / 60;
const JOG_BOUNDARY = 0.78;
const FULL_TURN = 2 * Math.PI;

/**
 * Prato de vinil (Skia) que gira com a posição do deck. Tocar no miolo faz scratch
 * (`scratchStart/scratchMove/scratchEnd`); arrastar na borda faz jog (nudge de pitch).
 * A conversão ângulo → segundos usa 33⅓ rpm, como um toca-discos.
 */
export const Platter = memo(function Platter({ deck, motion, size, loaded, coverSeed, coverUri, accent, label }: {
  deck: DeckIndex;
  motion: DeckMotion;
  size: number;
  loaded: boolean;
  coverSeed?: string;
  coverUri?: string;
  accent: string;
  label: string;
}) {
  const engine = useEngine();
  const { route } = useRouter();
  const scratch = useScratchGesture(deck);
  const enabled = loaded && route === 'dj';
  const center = size / 2;
  const reducedMotion = useReducedMotion();
  const tilt = useSharedValue({ x: 0, y: 0 });
  const [contact, setContact] = useState<'scratch' | 'jog' | null>(null);
  const pointer = useRef<{
    id: number;
    handlerTag: number;
    mode: 'scratch' | 'jog';
    angle: number;
    time: number;
    nearCenter: boolean;
  } | null>(null);

  const stop = useCallback((deactivate: boolean) => {
    const active = pointer.current;
    pointer.current = null;
    scratch.end();
    if (deactivate && active) GestureStateManager.deactivate(active.handlerTag);
  }, [scratch]);
  const release = useCallback((deactivate: boolean) => {
    stop(deactivate);
    setContact(null);
    tilt.value = reducedMotion ? { x: 0, y: 0 } : withSpring({ x: 0, y: 0 });
  }, [stop, reducedMotion, tilt]);

  // Orientation or navigation can replace or hide the control during a gesture.
  useEffect(() => {
    release(true);
    return () => stop(true);
  }, [size, enabled, release, stop]);
  useEffect(() => {
    if (!enabled) return;
    const subscription = AppState.addEventListener('change', state => {
      if (state !== 'active') release(true);
    });
    return () => subscription.remove();
  }, [enabled, release]);

  const gesture = useManualGesture({
    enabled,
    runOnJS: true,
    shouldCancelWhenOutside: false,
    onTouchesDown: ({ changedTouches, handlerTag }) => {
      const touch = changedTouches[0];
      if (!enabled || pointer.current || !touch) return;
      const x = touch.x - center;
      const y = touch.y - center;
      const distance = Math.hypot(x, y);
      const mode = distance > center * JOG_BOUNDARY ? 'jog' : 'scratch';
      if (distance > center || !scratch.start(mode)) {
        GestureStateManager.fail(handlerTag);
        return;
      }
      pointer.current = {
        id: touch.id, handlerTag, mode, angle: Math.atan2(y, x), time: Date.now(), nearCenter: distance < center * 0.18,
      };
      GestureStateManager.activate(handlerTag);
      setContact(mode);
      if (mode === 'scratch') hapticLight();
      if (!reducedMotion) tilt.value = withSpring({ x: -y / center * 2.8, y: x / center * 2.8 }, { damping: 19, stiffness: 230 });
    },
    onTouchesMove: ({ changedTouches }) => {
      const active = pointer.current;
      if (!active) return;
      const touch = changedTouches.find(({ id }) => id === active.id);
      if (!touch) return;
      const x = touch.x - center;
      const y = touch.y - center;
      const nearCenter = Math.hypot(x, y) < center * 0.18;
      const angle = Math.atan2(y, x);
      // At the spindle a small movement can flip atan2 by π.
      let delta = nearCenter || active.nearCenter ? 0 : angle - active.angle;
      if (delta > Math.PI) delta -= FULL_TURN;
      else if (delta < -Math.PI) delta += FULL_TURN;
      const now = Date.now();
      const dt = Math.max(1, now - active.time) / 1000;
      active.angle = angle;
      active.time = now;
      active.nearCenter = nearCenter;
      const turns = delta / FULL_TURN;
      scratch.move(active.mode === 'scratch' ? turns / RPS : Math.max(-1, Math.min(1, turns / dt)));
    },
    onTouchesUp: ({ changedTouches }) => {
      if (changedTouches.some(({ id }) => id === pointer.current?.id)) release(true);
    },
    onTouchesCancel: () => release(false),
    onFinalize: () => release(false),
  });

  const spin = useAnimatedStyle(() => ({
    transform: [{ rotate: `${reducedMotion && contact === null ? 0 : (motion.position.value * RPS * 360) % 360}deg` }],
  }));
  const perspective = useAnimatedStyle(() => ({ transform: [{ perspective: 640 }, { rotateX: `${tilt.value.x}deg` }, { rotateY: `${tilt.value.y}deg` }] }));
  const grooves = useMemo(() => Array.from({ length: 30 }, (_, i) => center * (0.392 + i * 0.016)), [center]);
  const labelSize = size * 0.36;

  return (
    <GestureDetector gesture={gesture} touchAction="none">
      <View
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={label}
        accessibilityState={{ disabled: !enabled }}
        accessibilityHint={enabled ? 'Arraste o vinil para fazer scratch ou a borda para ajustar o andamento.' : undefined}
        accessibilityActions={enabled ? [{ name: 'increment', label: 'Avançar um segundo' }, { name: 'decrement', label: 'Voltar um segundo' }] : undefined}
        onAccessibilityAction={({ nativeEvent }) => {
          if (!enabled || nativeEvent.actionName !== 'increment' && nativeEvent.actionName !== 'decrement') return;
          const target = engine.getSnapshot().decks[deck];
          if (!target?.loaded) return;
          const delta = nativeEvent.actionName === 'increment' ? 1 : -1;
          engine.seek(deck, Math.max(0, Math.min(target.durationSecs, target.positionSecs + delta)));
        }}
        style={{ width: size, height: size }}
      >
        <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, perspective]}>
          <Canvas style={StyleSheet.absoluteFill}>
            <Circle cx={center} cy={center + 2} r={center - 2} color="#080A0F" />
            <Circle cx={center} cy={center - 1} r={center - 4}>
              <SweepGradient c={vec(center, center)} colors={['#2B343E', '#444F5A', '#242832', '#74808C', '#2B343E']} positions={[0, 0.23, 0.5, 0.73, 1]} />
            </Circle>
            <Circle cx={center} cy={center - 1} r={center * 0.91} color="#131922" />
            <Circle cx={center} cy={center - 1} r={center * 0.88}>
              <RadialGradient c={vec(center * 0.48, center * 0.40)} r={center * 1.4} colors={['#242D37', '#161D27', '#11151D', '#171D26']} />
            </Circle>
            <Group opacity={loaded ? 0.58 : 0.37}>
              {grooves.map((r, i) => (
                <Circle key={r} cx={center} cy={center - 1} r={r} style="stroke" strokeWidth={i % 5 === 0 ? 0.65 : 0.42} color={i % 5 === 0 ? '#59636F' : '#45515D'} />
              ))}
            </Group>
            <Circle cx={center} cy={center - 1} r={center * 0.625} style="stroke" strokeWidth={center * 0.49}>
              <SweepGradient c={vec(center, center)} colors={['#CFE5FF00', '#CFE5FF16', '#CFE5FF00', '#CFE5FF00', '#E7F6FF2C', '#CFE5FF00']}
                positions={[0, 0.13, 0.26, 0.52, 0.72, 1]} />
            </Circle>
            <Circle cx={center} cy={center - 1} r={center * (contact === 'scratch' ? JOG_BOUNDARY : 0.919)}
              style="stroke" strokeWidth={contact ? 1.7 : 1} color={accent} opacity={contact ? 0.92 : loaded ? 0.63 : 0.22} />
            <Circle cx={center} cy={center - 1} r={center * 0.38} style="stroke" strokeWidth={1} color="#73808F" opacity={0.5} />
          </Canvas>
          <Animated.View style={[StyleSheet.absoluteFill, spin]}>
            <Canvas style={StyleSheet.absoluteFill}>
              <Line p1={vec(center, center * 0.14)} p2={vec(center, center * 0.24)} color={accent} strokeWidth={2} strokeCap="round" opacity={loaded ? 0.95 : 0.36} />
            </Canvas>
            <View style={[styles.label, { width: labelSize, height: labelSize, left: center - labelSize / 2,
              top: center - labelSize / 2 - 1, backgroundColor: '#222A34', borderColor: alpha(accent, loaded ? 0.42 : 0.24) }]}>
              {coverSeed ? <Cover seed={coverSeed} uri={coverUri} size={labelSize} round /> : (
                <Canvas style={StyleSheet.absoluteFill}>
                  <Circle cx={labelSize / 2} cy={labelSize / 2} r={labelSize / 2}>
                    <LinearGradient start={vec(0, 0)} end={vec(labelSize, labelSize)} colors={['#344351', '#18212B']} />
                  </Circle>
                </Canvas>
              )}
              <View style={[styles.spindle, { left: labelSize / 2 - 3, top: labelSize / 2 - 3 }]} />
            </View>
          </Animated.View>
        </Animated.View>
        {contact ? (
          <View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants" style={styles.contact}>
            <View style={[styles.contactDot, { backgroundColor: accent }]} />
            <Text style={styles.contactText} maxFontSizeMultiplier={1.25}>{contact === 'scratch' ? 'Scratch' : 'Jog'}</Text>
          </View>
        ) : null}
      </View>
    </GestureDetector>
  );
});

const styles = StyleSheet.create({
  label: { position: 'absolute', borderRadius: 999, overflow: 'hidden', borderWidth: StyleSheet.hairlineWidth },
  spindle: { position: 'absolute', width: 6, height: 6, borderRadius: 3, backgroundColor: '#DDE6EF', borderColor: '#808A98', borderWidth: 1 },
  contact: { position: 'absolute', bottom: 9, alignSelf: 'center', paddingHorizontal: 8, paddingVertical: 3,
    borderRadius: 7, backgroundColor: '#10171FEA', flexDirection: 'row', alignItems: 'center', gap: 4 },
  contactDot: { width: 5, height: 5, borderRadius: 3 },
  contactText: { color: '#EEF3F8', fontSize: 10, lineHeight: 12, fontWeight: '700', includeFontPadding: false },
});
