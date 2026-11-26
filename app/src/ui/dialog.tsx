import { useEffect, useSyncExternalStore } from 'react';
import { AccessibilityInfo, Alert, Modal, Pressable, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { usePalette } from '../vendor/vitrola/primitives';
import { dialogStore, type DialogAction, type DialogOptions, type DialogRequest, type ToastOptions, type ToastRequest } from './dialog-store';

export type { DialogAction, DialogActionStyle, DialogOptions, ToastOptions } from './dialog-store';

/**
 * Diálogos e avisos com a cara do Sarau (achado #25): cores do tema, botões em caixa de frase,
 * ação destrutiva em vermelho, a principal preenchida com a cor de destaque.
 *
 * API imperativa (qualquer tela pode usar, com o `<DialogHost />` montado uma vez no App):
 * - `showDialog({ title, message, actions })` → `Promise<number>` (índice da ação; -1 = fechado);
 * - `confirmDialog({ title, message, confirmLabel, cancelLabel, destructive })` → `Promise<boolean>`;
 * - `alertDialog(title, message?, closeLabel?)` → `Promise<void>`;
 * - `showToast({ message, actionLabel, onAction, durationMs })` → função que fecha o aviso
 *   (ex.: "Exemplo carregado · Desfazer").
 * Sem `DialogHost` montado (ex.: testes de tela isolada), cai no `Alert` do sistema.
 */
export function showDialog(options: DialogOptions): Promise<number> {
  if (!dialogStore.hasHost()) return systemAlert(options);
  return dialogStore.show(options);
}

export async function confirmDialog({ title, message, confirmLabel = 'Confirmar', cancelLabel = 'Cancelar', destructive = false }: {
  title: string; message?: string; confirmLabel?: string; cancelLabel?: string; destructive?: boolean;
}): Promise<boolean> {
  const index = await showDialog({
    title, message,
    actions: [{ label: cancelLabel, style: 'cancel' }, { label: confirmLabel, style: destructive ? 'destructive' : 'primary' }],
  });
  return index === 1;
}

export async function alertDialog(title: string, message?: string, closeLabel = 'Fechar'): Promise<void> {
  await showDialog({ title, message, actions: [{ label: closeLabel, style: 'cancel' }] });
}

export function showToast(options: ToastOptions): () => void {
  if (!dialogStore.hasHost()) {
    AccessibilityInfo.announceForAccessibility(options.message);
    return () => {};
  }
  return dialogStore.toast(options);
}

function systemAlert(options: DialogOptions): Promise<number> {
  const actions = options.actions?.length ? options.actions : [{ label: 'Fechar', style: 'cancel' as const }];
  return new Promise(resolve => {
    Alert.alert(options.title, options.message, actions.map((action, index) => ({
      text: action.label,
      style: action.style === 'destructive' ? 'destructive' : action.style === 'cancel' ? 'cancel' : 'default',
      onPress: () => { action.onPress?.(); resolve(index); },
    })), { cancelable: options.dismissable !== false, onDismiss: () => resolve(-1) });
  });
}

/** Monte uma vez, acima das telas (App.tsx). Mostra a fila de diálogos e o aviso atual. */
export function DialogHost() {
  useEffect(() => dialogStore.attachHost(), []);
  const state = useSyncExternalStore(dialogStore.subscribe, dialogStore.getState, dialogStore.getState);
  const dialog = state.dialogs[0];
  return (
    <>
      {state.toast ? <Toast key={state.toast.id} toast={state.toast} /> : null}
      <Modal visible={Boolean(dialog)} transparent animationType="fade" statusBarTranslucent navigationBarTranslucent
        onRequestClose={() => { if (dialog && dialog.dismissable !== false) dialogStore.answer(dialog.id, -1); }}>
        {dialog ? <DialogCard key={dialog.id} dialog={dialog} /> : null}
      </Modal>
    </>
  );
}

function DialogCard({ dialog }: { dialog: DialogRequest }) {
  const theme = usePalette();
  const { width, fontScale } = useWindowDimensions();
  const stacked = dialog.actions.length > 2 || dialog.actions.some(a => a.label.length * 9 * fontScale > Math.min(width - 64, 380) / 2 - 24);
  const close = () => { if (dialog.dismissable !== false) dialogStore.answer(dialog.id, -1); };
  return (
    <View style={styles.backdrop}>
      <Pressable accessibilityRole="button" accessibilityLabel="Fechar diálogo" style={[StyleSheet.absoluteFill, styles.scrim]} onPress={close} />
      <View accessibilityViewIsModal accessibilityRole="alert"
        style={[styles.card, { backgroundColor: theme.surface, borderColor: theme.border, maxWidth: Math.min(420, width - 32) }]}>
        <Text accessibilityRole="header" style={[styles.title, { color: theme.ink }]}>{dialog.title}</Text>
        {dialog.message ? <Text style={[styles.message, { color: theme.muted }]}>{dialog.message}</Text> : null}
        <View style={[styles.actions, stacked && styles.actionsStacked]}>
          {dialog.actions.map((action, index) => (
            <DialogButton key={`${index}-${action.label}`} action={action} stacked={stacked} onPress={() => dialogStore.answer(dialog.id, index)} />
          ))}
        </View>
      </View>
    </View>
  );
}

function DialogButton({ action, stacked, onPress }: { action: DialogAction; stacked: boolean; onPress: () => void }) {
  const theme = usePalette();
  const style = action.style ?? 'default';
  const filled = style === 'primary' || style === 'destructive';
  const fill = style === 'destructive' ? theme.danger : theme.accent;
  const ink = filled ? (style === 'destructive' ? theme.background : theme.accentInk) : style === 'cancel' ? theme.ink : theme.accent;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={action.label} onPress={onPress}
      style={({ pressed }) => [styles.button, stacked ? styles.buttonStacked : styles.buttonInline, {
        backgroundColor: filled ? fill : theme.elevated,
        borderColor: filled ? fill : theme.border,
        opacity: pressed ? 0.8 : 1,
      }]}>
      <Text style={[styles.buttonText, { color: ink }]} numberOfLines={2}>{action.label}</Text>
    </Pressable>
  );
}

function Toast({ toast }: { toast: ToastRequest }) {
  const theme = usePalette();
  const insets = useSafeAreaInsets();
  useEffect(() => {
    AccessibilityInfo.announceForAccessibility(toast.actionLabel ? `${toast.message}. ${toast.actionLabel} disponível.` : toast.message);
    const timer = setTimeout(() => dialogStore.dismissToast(toast.id), toast.durationMs ?? 6000);
    return () => clearTimeout(timer);
  }, [toast]);
  return (
    <View pointerEvents="box-none" style={[styles.toastWrap, { bottom: insets.bottom + 16, left: insets.left + 16, right: insets.right + 16 }]}>
      <View accessibilityLiveRegion="polite" style={[styles.toast, { backgroundColor: theme.ink }]}>
        <Text style={[styles.toastText, { color: theme.background }]} numberOfLines={3}>{toast.message}</Text>
        {toast.actionLabel ? (
          <Pressable accessibilityRole="button" accessibilityLabel={toast.actionLabel} hitSlop={6}
            onPress={() => dialogStore.dismissToast(toast.id, true)}
            style={({ pressed }) => [styles.toastAction, { opacity: pressed ? 0.7 : 1 }]}>
            <Text style={[styles.toastActionText, { color: theme.accentSoft }]}>{toast.actionLabel}</Text>
          </Pressable>
        ) : null}
        <Pressable accessibilityRole="button" accessibilityLabel="Fechar aviso" hitSlop={6} onPress={() => dialogStore.dismissToast(toast.id)}
          style={styles.toastClose}>
          <Text style={{ color: theme.background, fontSize: 16, fontWeight: '700' }}>×</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 16 },
  scrim: { backgroundColor: 'rgba(8,10,18,0.55)' },
  card: { width: '100%', borderRadius: 20, borderCurve: 'continuous', borderWidth: StyleSheet.hairlineWidth, padding: 20, gap: 10,
    shadowColor: '#000', shadowOpacity: 0.25, shadowRadius: 24, shadowOffset: { width: 0, height: 10 }, elevation: 12 },
  title: { fontSize: 19, fontWeight: '800', lineHeight: 25 },
  message: { fontSize: 15, lineHeight: 21 },
  actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8, marginTop: 8 },
  actionsStacked: { flexDirection: 'column-reverse', alignItems: 'stretch' },
  button: { minHeight: 46, borderRadius: 13, borderCurve: 'continuous', borderWidth: 1, paddingHorizontal: 16, alignItems: 'center', justifyContent: 'center' },
  buttonInline: { flexShrink: 1 },
  buttonStacked: { alignSelf: 'stretch' },
  buttonText: { fontSize: 15, fontWeight: '700', textAlign: 'center' },
  toastWrap: { position: 'absolute', alignItems: 'center', zIndex: 50, elevation: 50 },
  toast: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 52, maxWidth: 560, width: '100%', borderRadius: 14,
    borderCurve: 'continuous', paddingLeft: 16, paddingRight: 6, paddingVertical: 6,
    shadowColor: '#000', shadowOpacity: 0.22, shadowRadius: 16, shadowOffset: { width: 0, height: 6 }, elevation: 10 },
  toastText: { flex: 1, fontSize: 14, fontWeight: '600', lineHeight: 19 },
  toastAction: { minHeight: 44, minWidth: 44, paddingHorizontal: 10, justifyContent: 'center' },
  toastActionText: { fontSize: 14, fontWeight: '800' },
  toastClose: { minHeight: 44, minWidth: 44, alignItems: 'center', justifyContent: 'center' },
});
