import type { ReactNode } from 'react';
import { KeyboardAvoidingView, Modal, Platform, Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { useReducedMotion } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { usePalette } from '../vendor/vitrola/primitives';
import { SarauIcon } from './icons';

/** Sheet que sobe do rodapé (biblioteca no celular). Vidro só no chrome; o conteúdo fica em superfície opaca. */
export function Sheet({ visible, onClose, title, children, heightRatio = 0.62 }: {
  visible: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  heightRatio?: number;
}) {
  const theme = usePalette();
  const insets = useSafeAreaInsets();
  const reducedMotion = useReducedMotion();
  const { width, height } = useWindowDimensions();
  const panelWidth = Math.min(width, 960);
  return (
    <Modal visible={visible} transparent animationType={reducedMotion ? 'none' : 'slide'} onRequestClose={onClose} supportedOrientations={['portrait', 'landscape']}>
      <GestureHandlerRootView style={styles.gestureRoot}>
        <KeyboardAvoidingView style={styles.overlay} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessible={false} importantForAccessibility="no-hide-descendants" />
          <View accessibilityViewIsModal onAccessibilityEscape={onClose} style={[styles.sheet, { width: panelWidth, height: `${Math.round(heightRatio * 100)}%`,
            backgroundColor: theme.surface, borderColor: theme.border, paddingBottom: insets.bottom,
            paddingLeft: panelWidth === width ? insets.left : 0, paddingRight: panelWidth === width ? insets.right : 0 }]}>
            <View style={[styles.header, { borderColor: theme.border }, width > height && styles.compactHeader]}>
              <Text accessibilityRole="header" style={[styles.title, { color: theme.ink }]}>{title}</Text>
              <Pressable accessibilityRole="button" accessibilityLabel="Fechar" onPress={onClose}
                style={({ pressed }) => [styles.close, pressed && { backgroundColor: theme.elevated }]}>
                <SarauIcon name="close" color={theme.muted} size={18} />
              </Pressable>
            </View>
            {children}
          </View>
        </KeyboardAvoidingView>
      </GestureHandlerRootView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  gestureRoot: { flex: 1 },
  overlay: { flex: 1, justifyContent: 'flex-end', alignItems: 'center', backgroundColor: '#05070D74' },
  sheet: { borderTopLeftRadius: 18, borderTopRightRadius: 18, borderCurve: 'continuous', borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  header: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingLeft: 15, paddingRight: 5, paddingVertical: 2, borderBottomWidth: StyleSheet.hairlineWidth },
  compactHeader: { paddingVertical: 0 },
  title: { flex: 1, fontSize: 16, fontWeight: '700', letterSpacing: -0.3 },
  close: { width: 44, height: 44, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
});
