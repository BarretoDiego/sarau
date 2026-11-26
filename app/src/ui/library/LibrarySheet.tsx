import type { ReactNode } from 'react';
import { KeyboardAvoidingView, Modal, Platform, Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { useReducedMotion } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { usePalette } from '../../vendor/vitrola/primitives';
import { SarauIcon } from '../icons';
import { formFactorFor } from '../layout';
import { Sheet } from '../sheet';
import { librarySheetDetents } from './sheet-policy';

/**
 * Moldura do navegador da biblioteca, igual em todos os modos: no celular, folha de baixo que abre
 * na metade (cheia em paisagem ou com fonte grande) e arrasta até a tela cheia; no iPad, painel
 * lateral. O conteúdo desmonta ao fechar, e o navegador para a prévia nesse momento.
 * `heightRatio` é ignorado (compatibilidade): a altura segue `librarySheetDetents` em todo modo.
 */
export function LibrarySheet({ visible, onClose, title, children }: {
  visible: boolean; onClose: () => void; title: string; children: ReactNode;
  /** @deprecated A altura segue a política única da biblioteca. */
  heightRatio?: number;
}) {
  const { width, height, fontScale } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const form = formFactorFor(width, height);
  if (form.startsWith('phone')) {
    const detents = librarySheetDetents({ width, height, fontScale, topInset: insets.top });
    return <Sheet visible={visible} onClose={onClose} title={title} detents={detents}>{children}</Sheet>;
  }
  return <SidePanel visible={visible} onClose={onClose} title={title}>{children}</SidePanel>;
}

function SidePanel({ visible, onClose, title, children }: { visible: boolean; onClose: () => void; title: string; children: ReactNode }) {
  const theme = usePalette();
  const insets = useSafeAreaInsets();
  const reduced = useReducedMotion();
  const { width } = useWindowDimensions();
  const panelWidth = Math.min(480, Math.max(360, width * 0.42));
  return (
    <Modal visible={visible} transparent animationType={reduced ? 'none' : 'fade'} onRequestClose={onClose} supportedOrientations={['portrait', 'landscape']}>
      <GestureHandlerRootView style={styles.fill}>
        <KeyboardAvoidingView style={styles.overlay} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessible={false} importantForAccessibility="no-hide-descendants" />
          <View accessibilityViewIsModal onAccessibilityEscape={onClose} style={[styles.panel, {
            width: panelWidth, backgroundColor: theme.surface, borderColor: theme.border,
            paddingTop: insets.top, paddingBottom: insets.bottom, paddingRight: insets.right,
          }]}>
            <View style={[styles.header, { borderBottomColor: theme.border }]}>
              <Text accessibilityRole="header" style={[styles.title, { color: theme.ink }]} numberOfLines={2}>{title}</Text>
              <Pressable accessibilityRole="button" accessibilityLabel="Fechar biblioteca" onPress={onClose}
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
  fill: { flex: 1 },
  overlay: { flex: 1, flexDirection: 'row', justifyContent: 'flex-end', backgroundColor: '#05070D5C' },
  panel: { height: '100%', borderLeftWidth: StyleSheet.hairlineWidth, borderTopLeftRadius: 18, borderBottomLeftRadius: 18,
    borderCurve: 'continuous', overflow: 'hidden' },
  header: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingLeft: 15, paddingRight: 5, minHeight: 52, borderBottomWidth: StyleSheet.hairlineWidth },
  title: { flex: 1, fontSize: 17, fontWeight: '800', letterSpacing: -0.3 },
  close: { width: 44, height: 44, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
});
