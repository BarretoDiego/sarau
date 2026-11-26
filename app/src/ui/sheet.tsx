import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { KeyboardAvoidingView, Modal, Platform, Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { GestureDetector, GestureHandlerRootView, usePanGesture } from 'react-native-gesture-handler';
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withTiming } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { usePalette } from '../vendor/vitrola/primitives';
import { SarauIcon } from './icons';
import { settleDetent, type SheetDetents } from './library/sheet-policy';

/**
 * Sheet que sobe do rodapé (biblioteca no celular). Vidro só no chrome; o conteúdo fica em superfície opaca.
 * Com `detents`, o cabeçalho arrasta entre metade e tela cheia (e para baixo fecha); o puxador também
 * é um botão "Expandir/Reduzir" para quem não arrasta. Sem `detents`, a altura fixa `heightRatio`.
 */
export function Sheet({ visible, onClose, title, children, heightRatio = 0.62, detents }: {
  visible: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  heightRatio?: number;
  detents?: SheetDetents;
}) {
  const theme = usePalette();
  const insets = useSafeAreaInsets();
  const reducedMotion = useReducedMotion();
  const { width, height } = useWindowDimensions();
  const panelWidth = Math.min(width, 960);
  const fixedHeight = Math.round(height * heightRatio);
  const sheetHeight = useSharedValue(detents ? detents[detents.start] : fixedHeight);
  const [expanded, setExpanded] = useState(detents?.start === 'full');
  const dragStart = useRef(0);

  // Abrir de novo, girar a tela ou mudar a fonte recoloca a folha na posição inicial da política.
  const startKey = detents ? `${detents.start}:${detents.half}:${detents.full}` : `fixed:${fixedHeight}`;
  useEffect(() => {
    if (!visible) return;
    sheetHeight.value = detents ? detents[detents.start] : fixedHeight;
    setExpanded(detents?.start === 'full');
  }, [visible, startKey]);

  const moveTo = useCallback((target: number) => {
    sheetHeight.value = reducedMotion ? target : withTiming(target, { duration: 220 });
  }, [reducedMotion, sheetHeight]);

  const snap = useCallback((to: 'close' | 'half' | 'full') => {
    if (!detents) return;
    if (to === 'close') {
      onClose();
      return;
    }
    moveTo(detents[to]);
    setExpanded(to === 'full' && detents.full > detents.half);
  }, [detents, moveTo, onClose]);

  const pan = usePanGesture({
    enabled: !!detents,
    runOnJS: true,
    maxPointers: 1,
    activeOffsetY: [-6, 6],
    failOffsetX: [-24, 24],
    shouldCancelWhenOutside: false,
    onActivate: () => { dragStart.current = sheetHeight.value; },
    onUpdate: ({ translationY }) => {
      if (!detents) return;
      sheetHeight.value = Math.max(detents.half * 0.4, Math.min(detents.full, dragStart.current - translationY));
    },
    onDeactivate: ({ velocityY }) => {
      if (detents) snap(settleDetent(detents, sheetHeight.value, velocityY));
    },
  });

  const animated = useAnimatedStyle(() => ({ height: sheetHeight.value }));
  const canGrow = !!detents && detents.full > detents.half;

  const header = (
    <View style={[styles.header, { borderColor: theme.border }, width > height && styles.compactHeader]}>
      {detents ? (
        <Pressable accessibilityRole="button" disabled={!canGrow}
          accessibilityLabel={expanded ? `Reduzir ${title}` : `Expandir ${title} para a tela cheia`}
          accessibilityHint="Ou arraste o cabeçalho para cima e para baixo"
          onPress={() => snap(expanded ? 'half' : 'full')} style={styles.grabberHit} hitSlop={8}>
          <View style={[styles.grabber, { backgroundColor: theme.border }]} />
        </Pressable>
      ) : null}
      <View style={styles.titleRow}>
        <Text accessibilityRole="header" style={[styles.title, { color: theme.ink }]} numberOfLines={2}>{title}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel="Fechar" onPress={onClose}
          style={({ pressed }) => [styles.close, pressed && { backgroundColor: theme.elevated }]}>
          <SarauIcon name="close" color={theme.muted} size={18} />
        </Pressable>
      </View>
    </View>
  );

  return (
    <Modal visible={visible} transparent animationType={reducedMotion ? 'none' : 'slide'} onRequestClose={onClose} supportedOrientations={['portrait', 'landscape']}>
      <GestureHandlerRootView style={styles.gestureRoot}>
        <KeyboardAvoidingView style={styles.overlay} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessible={false} importantForAccessibility="no-hide-descendants" />
          <Animated.View accessibilityViewIsModal onAccessibilityEscape={onClose} style={[styles.sheet, animated, { width: panelWidth,
            backgroundColor: theme.surface, borderColor: theme.border, paddingBottom: insets.bottom,
            paddingLeft: panelWidth === width ? insets.left : 0, paddingRight: panelWidth === width ? insets.right : 0 }]}>
            {detents ? <GestureDetector gesture={pan} touchAction="pan-x">{header}</GestureDetector> : header}
            {children}
          </Animated.View>
        </KeyboardAvoidingView>
      </GestureHandlerRootView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  gestureRoot: { flex: 1 },
  overlay: { flex: 1, justifyContent: 'flex-end', alignItems: 'center', backgroundColor: '#05070D74' },
  sheet: { borderTopLeftRadius: 18, borderTopRightRadius: 18, borderCurve: 'continuous', borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  header: { paddingLeft: 15, paddingRight: 5, paddingVertical: 2, borderBottomWidth: StyleSheet.hairlineWidth },
  compactHeader: { paddingVertical: 0 },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  grabberHit: { alignSelf: 'center', width: 88, height: 28, alignItems: 'center', justifyContent: 'center', marginLeft: 10 },
  grabber: { width: 40, height: 5, borderRadius: 3 },
  title: { flex: 1, fontSize: 16, fontWeight: '700', letterSpacing: -0.3 },
  close: { width: 44, height: 44, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
});
