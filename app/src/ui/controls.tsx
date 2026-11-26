import { memo, useMemo, useRef, useState, type ReactNode } from 'react';
import { PanResponder, Pressable, StyleSheet, Text, View, type LayoutChangeEvent, type StyleProp, type ViewStyle } from 'react-native';
import { Canvas, Circle, LinearGradient, Path, Skia, vec } from '@shopify/react-native-skia';
import { LinearGradient as SurfaceGradient } from 'expo-linear-gradient';
import { GestureDetector, useExclusiveGestures, usePanGesture, useTapGesture } from 'react-native-gesture-handler';
import { alpha } from '../vendor/vitrola/ambient';
import { hapticSelection } from '../vendor/vitrola/haptics';
import { usePalette } from '../vendor/vitrola/primitives';
import { adjustFaderValue, faderSnapStep, faderValueAt, shouldPulseFader } from './fader-interaction';
import { SarauIcon, type SarauIconName } from './icons';

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

/**
 * Knob rotativo: arrastar na vertical muda o valor (150 pt = curso inteiro), toque duplo volta ao padrão.
 * Acessível como "ajustável" (VoiceOver/TalkBack: deslizar para cima/baixo).
 */
export const Knob = memo(function Knob({ label, accessibilityLabel, value, min = 0, max = 1, defaultValue, onChange, color, size = 48, bipolar = false, format }: {
  label: string;
  accessibilityLabel?: string;
  value: number;
  min?: number;
  max?: number;
  defaultValue?: number;
  onChange: (value: number) => void;
  color?: string;
  size?: number;
  /** Desenha o arco a partir do centro (EQ, filtro). */
  bipolar?: boolean;
  format?: (value: number) => string;
}) {
  const theme = usePalette();
  const state = useRef({ value, dragValue: value, lastY: 0, lastTap: 0, startedAt: 0 });
  const [adjusting, setAdjusting] = useState(false);
  state.current.value = value;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const reset = defaultValue ?? (bipolar ? (min + max) / 2 : min);

  const responder = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: () => {
      state.current.startedAt = Date.now();
      state.current.dragValue = state.current.value;
      state.current.lastY = 0;
      setAdjusting(true);
    },
    onPanResponderMove: (_, g) => {
      // Move sideways away from the knob to slow down without jumping its value.
      const travel = 128 + Math.min(312, Math.max(0, Math.abs(g.dx) - 16) * 4);
      const stateNow = state.current;
      stateNow.dragValue = clamp(stateNow.dragValue + (stateNow.lastY - g.dy) / travel * (max - min), min, max);
      stateNow.lastY = g.dy;
      onChangeRef.current(stateNow.dragValue);
    },
    onPanResponderRelease: (_, g) => {
      const now = Date.now();
      const tap = Math.hypot(g.dx, g.dy) < 5 && now - state.current.startedAt < 230;
      if (tap && now - state.current.lastTap < 310) {
        onChangeRef.current(reset);
        hapticSelection();
        state.current.lastTap = 0;
      } else state.current.lastTap = tap ? now : 0;
      setAdjusting(false);
    },
    onPanResponderTerminate: () => setAdjusting(false),
  }), [min, max, reset]);

  const norm = (value - min) / (max - min);
  const stroke = 4;
  const r = size / 2 - stroke;
  const startAngle = 135;
  const sweep = 270;
  const track = useMemo(() => {
    const p = Skia.PathBuilder.Make();
    p.addArc({ x: stroke, y: stroke, width: size - stroke * 2, height: size - stroke * 2 }, startAngle, sweep);
    return p.detach();
  }, [size]);
  const arc = useMemo(() => {
    const p = Skia.PathBuilder.Make();
    const from = bipolar ? startAngle + sweep / 2 : startAngle;
    const to = startAngle + sweep * norm;
    p.addArc({ x: stroke, y: stroke, width: size - stroke * 2, height: size - stroke * 2 }, Math.min(from, to), Math.abs(to - from) || 0.01);
    return p.detach();
  }, [size, norm, bipolar]);
  const angle = ((startAngle + sweep * norm) * Math.PI) / 180;
  const tint = color ?? theme.accent;
  const step = (max - min) / 20;

  return (
    <View
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityHint="Arraste na vertical para ajustar. Afaste o dedo para o lado para ajuste fino. Toque duas vezes para restaurar."
      accessibilityValue={{ text: format ? format(value) : `${Math.round(norm * 100)} %` }}
      accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }, { name: 'activate', label: 'Voltar ao padrão' }]}
      onAccessibilityAction={event => {
        if (event.nativeEvent.actionName === 'increment') onChange(clamp(value + step, min, max));
        if (event.nativeEvent.actionName === 'decrement') onChange(clamp(value - step, min, max));
        if (event.nativeEvent.actionName === 'activate') onChange(reset);
      }}
      style={[styles.knobWrap, { width: Math.max(44, size) }]}
      {...responder.panHandlers}
    >
      <Canvas style={{ width: size, height: size }}>
        <Circle cx={size / 2} cy={size / 2 + 1} r={r - 2} color={theme.background} />
        <Circle cx={size / 2} cy={size / 2} r={r - 2}>
          <LinearGradient start={vec(0, 0)} end={vec(size, size)} colors={[theme.border, theme.elevated, theme.background]} />
        </Circle>
        <Circle cx={size / 2} cy={size / 2} r={r - 4} style="stroke" strokeWidth={0.5} color={theme.muted} opacity={0.48} />
        <Path path={track} style="stroke" strokeWidth={stroke} strokeCap="round" color={theme.border} />
        <Path path={arc} style="stroke" strokeWidth={stroke} strokeCap="round" color={tint} />
        <Circle cx={size / 2 + Math.cos(angle) * (r - 8)} cy={size / 2 + Math.sin(angle) * (r - 8)} r={2.5} color={theme.ink} />
      </Canvas>
      <Text style={[styles.knobLabel, { color: adjusting ? theme.ink : theme.muted }]} numberOfLines={1}>
        {adjusting ? (format ? format(value) : `${Math.round(norm * 100)}%`) : label}
      </Text>
    </View>
  );
});

/**
 * Fader linear (vertical para canal/pitch, horizontal para crossfader). O toque pula para a posição e arrasta.
 * O movimento é contínuo por padrão. `snapStep` usa as unidades de `value`.
 */
export const Fader = memo(function Fader({ label, value, min = 0, max = 1, onChange, orientation = 'vertical', length, thickness = 44, color, center = false, haptics = false, snapStep, valueText, style }: {
  label: string;
  value: number;
  min?: number;
  max?: number;
  onChange: (value: number) => void;
  orientation?: 'vertical' | 'horizontal';
  length?: number;
  thickness?: number;
  color?: string;
  /** Marca de centro (crossfader, pitch). */
  center?: boolean;
  haptics?: boolean;
  snapStep?: number;
  valueText?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = usePalette();
  const [measuredSize, setMeasuredSize] = useState(120);
  const size = length ?? measuredSize;
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const previousGestureValue = useRef(value);
  const lastPulseAt = useRef(0);
  const vertical = orientation === 'vertical';
  const cap = 22;
  const range = { min, max, snapStep: faderSnapStep(snapStep) };

  const update = ({ x, y }: { x: number; y: number }, started: boolean) => {
    const travel = Math.max(1, sizeRef.current - cap);
    const pos = vertical ? y : x;
    const n = clamp((pos - cap / 2) / travel, 0, 1);
    const next = faderValueAt(min + (vertical ? 1 - n : n) * (max - min), range);
    const previous = previousGestureValue.current;
    previousGestureValue.current = next;

    if (haptics) {
      const now = performance.now();
      if (started || shouldPulseFader(previous, next, range, now - lastPulseAt.current, center)) {
        lastPulseAt.current = now;
        hapticSelection();
      }
    }
    if (started || range.snapStep === undefined || next !== previous) onChangeRef.current(next);
  };
  const pan = usePanGesture({
    runOnJS: true,
    maxPointers: 1,
    activeOffsetX: vertical ? undefined : [-4, 4],
    activeOffsetY: vertical ? [-4, 4] : undefined,
    failOffsetX: vertical ? [-8, 8] : undefined,
    failOffsetY: vertical ? undefined : [-8, 8],
    shouldCancelWhenOutside: false,
    onActivate: event => update(event, true),
    onUpdate: event => update(event, false),
  });
  const tap = useTapGesture({ runOnJS: true, maxDistance: 8, onActivate: event => update(event, true) });
  const gesture = useExclusiveGestures(pan, tap);

  const norm = (value - min) / (max - min);
  const offset = (vertical ? 1 - norm : norm) * Math.max(0, size - cap);
  const tint = color ?? theme.accent;
  const onLayout = (e: LayoutChangeEvent) => setMeasuredSize(vertical ? e.nativeEvent.layout.height : e.nativeEvent.layout.width);

  return (
    <GestureDetector gesture={gesture} touchAction={vertical ? 'pan-x' : 'pan-y'}>
      <View
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={label}
        accessibilityValue={{ text: valueText ?? `${Math.round(norm * 100)} %` }}
        accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
        onAccessibilityAction={event => {
          const { actionName } = event.nativeEvent;
          if (actionName !== 'increment' && actionName !== 'decrement') return;
          const next = adjustFaderValue(value, actionName === 'increment' ? 1 : -1, range);
          if (next !== value && haptics) hapticSelection();
          if (next !== value || range.snapStep === undefined) onChange(next);
        }}
        onLayout={length ? undefined : onLayout}
        style={[vertical ? { width: thickness, height: length ?? '100%' } : { height: thickness, width: length ?? '100%' }, style]}
      >
        <View pointerEvents="none" style={[styles.faderTrack, vertical
          ? { left: thickness / 2 - 2, top: cap / 2, bottom: cap / 2, width: 4, backgroundColor: theme.border }
          : { top: thickness / 2 - 2, left: cap / 2, right: cap / 2, height: 4, backgroundColor: theme.border }]} />
        {center ? <View pointerEvents="none" style={[styles.faderTrack, vertical
          ? { left: thickness / 2 - 9, width: 18, height: 2, top: size / 2 - 1, backgroundColor: theme.muted }
          : { top: thickness / 2 - 9, height: 18, width: 2, left: size / 2 - 1, backgroundColor: theme.muted }]} /> : null}
        <View pointerEvents="none" style={[styles.faderCap, { backgroundColor: theme.surface, borderColor: alpha(tint, 0.65) },
          vertical ? { left: 2, right: 2, height: cap, top: offset } : { top: 2, bottom: 2, width: cap, left: offset }]}>
          <SurfaceGradient pointerEvents="none" colors={[theme.border, theme.elevated, theme.surface]} style={StyleSheet.absoluteFill} />
          <View style={[vertical ? { height: 2, width: '60%' } : { width: 2, height: '60%' }, { backgroundColor: tint, borderRadius: 1 }]} />
        </View>
      </View>
    </GestureDetector>
  );
});

/** Botão compacto de controle (≥ 44 pt), com estado ligado e cor de deck opcional. */
export function ControlButton({ label, icon, text, onPress, onLongPress, active, primary, color, inkOn, wide, disabled, onPressIn, onPressOut, style }: {
  label: string;
  icon?: SarauIconName;
  text?: string;
  onPress?: () => void;
  onLongPress?: () => void;
  onPressIn?: () => void;
  onPressOut?: () => void;
  active?: boolean;
  primary?: boolean;
  color?: string;
  inkOn?: string;
  wide?: boolean;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const theme = usePalette();
  const tint = color ?? theme.accent;
  const lit = active || primary && !disabled;
  const ink = lit ? (inkOn ?? theme.accentInk) : theme.ink;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected: active, disabled }}
      disabled={disabled}
      onPress={() => { hapticSelection(); onPress?.(); }}
      onLongPress={onLongPress}
      onPressIn={onPressIn}
      onPressOut={onPressOut}
      style={({ pressed }) => [styles.button, wide && styles.buttonWide, {
        backgroundColor: lit ? tint : theme.elevated,
        borderColor: lit ? tint : theme.border,
        opacity: disabled ? 0.53 : pressed ? 0.82 : 1,
        transform: [{ scale: pressed ? 0.97 : 1 }],
      }, style]}
    >
      <SurfaceGradient pointerEvents="none" colors={['#FFFFFF13', 'transparent', '#080D170C']} style={StyleSheet.absoluteFill} />
      {icon ? <SarauIcon name={icon} color={ink} size={18} /> : null}
      {text ? <Text style={[styles.buttonText, { color: ink }]} numberOfLines={1}>{text}</Text> : null}
    </Pressable>
  );
}

/** Abas segmentadas pequenas (EQ/FX, Pads/Chop/Seq…). */
export function Segmented<T extends string>({ options, value, onChange, label, disabled }: {
  options: readonly { id: T; label: string }[];
  value: T | null;
  onChange: (id: T) => void;
  label: string;
  disabled?: boolean;
}) {
  const theme = usePalette();
  return (
    <View accessibilityRole="tablist" accessibilityLabel={label} style={[styles.segmented, { backgroundColor: theme.elevated, borderColor: theme.border }]}>
      {options.map(option => {
        const selected = option.id === value;
        return (
          <Pressable key={option.id} accessibilityRole="tab" accessibilityState={{ selected, disabled }} accessibilityLabel={option.label} disabled={disabled}
            onPress={() => { hapticSelection(); onChange(option.id); }}
            style={[styles.segment, selected && { backgroundColor: theme.accent }]}>
            <Text style={{ color: selected ? theme.accentInk : theme.ink, fontWeight: selected ? '800' : '600', fontSize: 13 }} numberOfLines={1}>{option.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function SectionTitle({ children }: { children: ReactNode }) {
  const theme = usePalette();
  return <Text accessibilityRole="header" style={[styles.section, { color: theme.muted }]}>{children}</Text>;
}

const styles = StyleSheet.create({
  knobWrap: { alignItems: 'center', gap: 2, minWidth: 44 },
  knobLabel: { fontSize: 10, lineHeight: 12, includeFontPadding: false, fontWeight: '700', fontVariant: ['tabular-nums'], letterSpacing: 0.2 },
  faderTrack: { position: 'absolute', borderRadius: 2 },
  faderCap: { position: 'absolute', borderWidth: 1, borderRadius: 6, borderCurve: 'continuous', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  button: {
    minWidth: 44, minHeight: 44, paddingHorizontal: 10, borderRadius: 9, borderCurve: 'continuous', borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, overflow: 'hidden',
  },
  buttonWide: { paddingHorizontal: 16 },
  buttonText: { fontSize: 12, fontWeight: '700', letterSpacing: 0.15 },
  segmented: { flexDirection: 'row', borderRadius: 12, borderCurve: 'continuous', borderWidth: StyleSheet.hairlineWidth, padding: 3, gap: 3 },
  segment: { flex: 1, minHeight: 38, borderRadius: 9, borderCurve: 'continuous', alignItems: 'center', justifyContent: 'center', paddingHorizontal: 8 },
  section: { fontSize: 12, fontWeight: '800', letterSpacing: 0.8, textTransform: 'uppercase' },
});
