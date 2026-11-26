import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View, useColorScheme, type GestureResponderEvent } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withSpring } from 'react-native-reanimated';
import { alpha } from '../../vendor/vitrola/ambient';
import { hapticLight } from '../../vendor/vitrola/haptics';
import { usePalette } from '../../vendor/vitrola/primitives';
import { BANK_LABELS, bankColors, padAtPoint, padGridPosition, velocityFromTouch, type VelocityMode } from './pad-math';

export type PadAssignment = { name: string; coverSeed: string; coverUri?: string; excerpt?: boolean };
export type PadImportStatus = 'loading' | 'failed';
type Strike = { velocity: number; held: boolean };
type TouchOwner = { pad: number; velocity: number; plays: boolean };

const RESTING_FACE = ['#FFFFFF10', '#FFFFFF00', '#08091229'] as const;
const LIT_FACE = ['#FFFFFF24', '#FFFFFF00', '#42270812'] as const;

/** Android reports every finger in its initial target's coordinates. The grid owns that
 * target so each new pointer can be routed to its actual pad, independently of older fingers. */
export const PadGrid = memo(function PadGrid({ bank, size, gap = 7, assignments, imports, selected, velocityMode, velocityCurve, haptics, onTrigger, onRelease, onSelect }: {
  bank: number;
  size: number;
  gap?: number;
  assignments: Record<number, PadAssignment | undefined>;
  imports: Record<number, PadImportStatus | undefined>;
  selected: number;
  velocityMode: VelocityMode;
  velocityCurve: number;
  haptics: boolean;
  onTrigger: (pad: number, velocity: number) => void;
  onRelease: (pad: number) => void;
  onSelect: (pad: number) => void;
}) {
  const padSize = (size - gap * 3) / 4;
  const [strikes, setStrikes] = useState<Partial<Record<number, Strike>>>({});
  const fingers = useRef(new Map<number, number | null>());
  const touchOrigin = useRef<{ x: number; y: number } | null>(null);
  const heldPads = useRef(new Map<number, TouchOwner>());
  const flashTimers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const accessibilityTimers = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const release = useRef(onRelease);
  release.current = onRelease;

  useEffect(() => () => {
    flashTimers.current.forEach(clearTimeout);
    accessibilityTimers.current.forEach(clearTimeout);
    heldPads.current.forEach(owner => { if (owner.plays) release.current(owner.pad); });
    flashTimers.current.clear();
    accessibilityTimers.current.clear();
    heldPads.current.clear();
    fingers.current.clear();
    touchOrigin.current = null;
  }, []);

  const start = useCallback((id: number, pad: number, velocity: number) => {
    if (fingers.current.has(id)) return;
    fingers.current.set(id, pad);
    if (heldPads.current.has(pad)) return;

    const staleFlash = flashTimers.current.get(pad);
    if (staleFlash) clearTimeout(staleFlash);
    flashTimers.current.delete(pad);
    const plays = Boolean(assignments[pad]);
    heldPads.current.set(pad, { pad, velocity, plays });
    if (plays) onTrigger(pad, velocity);
    setStrikes(current => ({ ...current, [pad]: { velocity, held: true } }));
    onSelect(pad);
    if (haptics) hapticLight();
  }, [assignments, onTrigger, onSelect, haptics]);

  const finish = useCallback((id: number) => {
    const pad = fingers.current.get(id);
    fingers.current.delete(id);
    if (pad === undefined || pad === null) return;
    if (Array.from(fingers.current.values()).includes(pad)) return;
    const owner = heldPads.current.get(pad);
    if (!owner) return;
    heldPads.current.delete(pad);
    if (owner.plays) release.current(pad);
    setStrikes(current => ({ ...current, [pad]: { velocity: owner.velocity, held: false } }));
    flashTimers.current.set(pad, setTimeout(() => {
      setStrikes(current => {
        const next = { ...current };
        delete next[pad];
        return next;
      });
      flashTimers.current.delete(pad);
    }, 85));
  }, []);

  const onTouchStart = (event: GestureResponderEvent) => {
    for (const touch of event.nativeEvent.changedTouches) {
      if (fingers.current.has(touch.identifier)) continue;
      // Keep the initial origin even if Android remeasures a moved first pointer over another view.
      touchOrigin.current ??= { x: touch.pageX - touch.locationX, y: touch.pageY - touch.locationY };
      const point = padAtPoint(touch.pageX - touchOrigin.current.x, touch.pageY - touchOrigin.current.y, size, gap);
      if (point) start(touch.identifier, point.pad, velocityFromTouch(point.y, padSize, velocityMode, velocityCurve));
      else fingers.current.set(touch.identifier, null);
    }
  };
  const onTouchEnd = (event: GestureResponderEvent) => {
    for (const touch of event.nativeEvent.changedTouches) finish(touch.identifier);
    if (!Array.from(fingers.current.keys()).some(id => id >= 0)) touchOrigin.current = null;
  };
  const onTouchCancel = () => {
    for (const id of fingers.current.keys()) if (id >= 0) finish(id);
    touchOrigin.current = null;
  };
  const onAccessibleStrike = useCallback((pad: number) => {
    if (heldPads.current.has(pad)) return;
    const id = -pad - 1;
    start(id, pad, velocityMode === 'fixed' ? 127 : 100);
    accessibilityTimers.current.set(pad, setTimeout(() => {
      finish(id);
      accessibilityTimers.current.delete(pad);
    }, 120));
  }, [finish, start, velocityMode]);

  return (
    <View pointerEvents="box-only" style={{ width: size, height: size }}
      onTouchStart={onTouchStart} onTouchEnd={onTouchEnd} onTouchCancel={onTouchCancel}>
      {Array.from({ length: 16 }, (_, pad) => {
        const { row, col } = padGridPosition(pad);
        return (
          <Pad key={pad} bank={bank} pad={pad} size={padSize} left={col * (padSize + gap)} top={row * (padSize + gap)}
            assignment={assignments[pad]} importStatus={imports[pad]} selected={selected === pad} strike={strikes[pad]}
            onAccessibleStrike={onAccessibleStrike} />
        );
      })}
    </View>
  );
});

const Pad = memo(function Pad({ bank, pad, size, left, top, assignment, importStatus, selected, strike, onAccessibleStrike }: {
  bank: number; pad: number; size: number; left: number; top: number; assignment?: PadAssignment;
  importStatus?: PadImportStatus; selected: boolean; strike?: Strike; onAccessibleStrike: (pad: number) => void;
}) {
  const scheme = useColorScheme() === 'light' ? 'light' : 'dark';
  const theme = usePalette();
  const colors = bankColors(bank, scheme);
  const reducedMotion = useReducedMotion();
  const travel = useSharedValue(0);
  const velocity = strike?.velocity ?? 0;
  const held = Boolean(strike?.held);
  useEffect(() => {
    if (reducedMotion) {
      travel.value = 0;
      return;
    }
    const amount = held ? 0.8 + velocity / 106 : 0;
    travel.value = withSpring(amount, held ? { stiffness: 640, damping: 28 } : { stiffness: 350, damping: 21 });
  }, [held, reducedMotion, travel, velocity]);
  const movingFace = useAnimatedStyle(() => ({ transform: [
    { translateY: travel.value },
    { scale: 1 - travel.value * 0.013 },
  ] }));

  const lit = Boolean(strike && assignment);
  const fg = lit ? colors.litInk : colors.ink;
  const number = String(pad + 1).padStart(2, '0');
  const content = assignment?.name ?? (importStatus === 'loading' ? 'Carregando' : importStatus === 'failed' ? 'Falha ao carregar' : undefined);
  const label = `Pad ${pad + 1}, ${content ?? 'vazio'}, banco ${BANK_LABELS[bank]}`;
  const hint = importStatus === 'failed' ? 'Use a opção de tentar novamente no painel do sample.'
    : assignment ? 'Toque para disparar o sample.' : 'Selecione para carregar um sample.';

  return (
    <View accessible accessibilityRole="button" accessibilityLabel={label} accessibilityHint={hint}
      accessibilityState={{ selected, busy: importStatus === 'loading' }}
      accessibilityActions={[{ name: 'activate' }]}
      onAccessibilityAction={event => { if (event.nativeEvent.actionName === 'activate') onAccessibleStrike(pad); }}
      style={[styles.seat, { width: size, height: size, left, top, backgroundColor: scheme === 'dark' ? '#090B11' : '#C6C4CF' }]}>
      <Animated.View pointerEvents="none" style={[styles.face, movingFace, {
        backgroundColor: lit ? colors.lit : colors.fill,
        borderColor: lit || selected ? colors.lit : colors.edge,
      }]}>
        <LinearGradient pointerEvents="none" colors={lit ? LIT_FACE : RESTING_FACE} locations={[0, 0.24, 1]} style={StyleSheet.absoluteFill} />
        <View style={styles.top}>
          <Text style={[styles.number, { color: fg, opacity: selected || lit ? 1 : 0.75 }]}>{number}</Text>
          {importStatus === 'loading' ? <ActivityIndicator color={fg} size="small" /> :
            (assignment || selected || importStatus === 'failed') && <View style={[styles.led, {
              backgroundColor: importStatus === 'failed' ? theme.danger : lit ? fg : colors.lit,
              opacity: assignment || lit || importStatus === 'failed' ? 1 : 0.6,
            }]} />}
        </View>
        {content ? <Text maxFontSizeMultiplier={1.4} style={[styles.name, { color: fg, fontSize: size < 58 ? 10 : 12 }]}
          numberOfLines={2} lineBreakStrategyIOS="standard" textBreakStrategy="simple">{content}</Text> : null}
        {lit ? <View style={[styles.meter, { width: `${Math.round((velocity / 127) * 100)}%`, backgroundColor: alpha(fg, 0.72) }]} /> : null}
      </Animated.View>
    </View>
  );
});

const styles = StyleSheet.create({
  seat: { position: 'absolute', borderRadius: 9, borderCurve: 'continuous' },
  face: { position: 'absolute', top: 0, right: 0, bottom: 2, left: 0, overflow: 'hidden', borderRadius: 8, borderCurve: 'continuous',
    borderWidth: 1, paddingHorizontal: 7, paddingVertical: 6, justifyContent: 'space-between' },
  top: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 17 },
  led: { width: 5, height: 5, borderRadius: 3, marginRight: 1 },
  number: { fontSize: 12, fontWeight: '700', fontVariant: ['tabular-nums'] },
  name: { fontWeight: '600', lineHeight: 14 },
  meter: { position: 'absolute', left: 0, bottom: 0, height: 2 },
});
