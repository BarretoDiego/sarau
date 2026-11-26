import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, AppState, Linking, Modal, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { useReducedMotion } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { SarauIcon } from '../ui/icons';
import { Action, usePalette } from '../vendor/vitrola/primitives';

/** Leitor de QR em tela cheia. Só lê QR; nada é gravado ou enviado além do texto lido. */
export function QrScanner({ visible, onClose, onScan }: { visible: boolean; onClose: () => void; onScan: (data: string) => void }) {
  return visible ? <ScannerModal onClose={onClose} onScan={onScan} /> : null;
}

function ScannerModal({ onClose, onScan }: { onClose: () => void; onScan: (data: string) => void }) {
  const theme = usePalette();
  const insets = useSafeAreaInsets();
  const reducedMotion = useReducedMotion();
  const { width, height } = useWindowDimensions();
  const [permission, request, getPermission] = useCameraPermissions({ get: false });
  const [cameraError, setCameraError] = useState(false);
  const [permissionError, setPermissionError] = useState(false);
  const [active, setActive] = useState(AppState.currentState == null || AppState.currentState === 'active');
  const done = useRef(false);
  const frameSize = Math.min(255, width - insets.left - insets.right - 56, height - insets.top - insets.bottom - 132);

  useEffect(() => {
    if (!active) return;
    void getPermission().then(() => setPermissionError(false)).catch(() => setPermissionError(true));
  }, [active, getPermission]);
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => setActive(state === 'active'));
    return () => subscription.remove();
  }, []);

  const close = () => {
    done.current = true;
    onClose();
  };
  const cameraVisible = permission?.granted && !cameraError;
  return (
    <Modal visible animationType={reducedMotion ? 'none' : 'fade'} onRequestClose={close} supportedOrientations={['portrait', 'landscape']}>
      <View accessibilityViewIsModal onAccessibilityEscape={close} style={[styles.root, { backgroundColor: cameraVisible ? '#080A10' : theme.background }]}>
        {cameraVisible ? (
          <>
            {active ? <CameraView
              style={StyleSheet.absoluteFill}
              facing="back"
              barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
              onMountError={() => setCameraError(true)}
              onBarcodeScanned={result => {
                if (done.current || !result.data) return;
                done.current = true;
                onScan(result.data);
              }}
            /> : null}
            <View pointerEvents="none" style={[styles.cameraGuide, { paddingTop: insets.top + 52, paddingBottom: insets.bottom + 16 }]}>
              {frameSize > 0 ? <View style={[styles.frame, { width: frameSize, height: frameSize }]} /> : null}
              <Text style={styles.hint}>Aponte a câmera para o QR do convite</Text>
            </View>
          </>
        ) : (
          <ScrollView contentContainerStyle={[styles.ask, { paddingTop: insets.top + 64, paddingBottom: insets.bottom + 24 }]}>
            <SarauIcon name="qr" color={theme.accent} size={40} />
            <Text accessibilityRole="header" style={[styles.title, { color: theme.ink }]}>
              {cameraError ? 'Câmera indisponível' : 'Ler QR Code'}
            </Text>
            {cameraError ? <Action label="Tentar abrir a câmera" onPress={() => setCameraError(false)} />
              : !permission && !permissionError ? <ActivityIndicator accessibilityLabel="Verificando permissão da câmera" color={theme.accent} />
                : <Action label={permission?.canAskAgain === false ? 'Abrir ajustes do sistema' : 'Permitir câmera'} onPress={() => {
                  setPermissionError(false);
                  const action = permission?.canAskAgain === false ? Linking.openSettings() : request();
                  void action.catch(() => setPermissionError(true));
                }} />}
            {permissionError ? <Text accessibilityLiveRegion="polite" style={[styles.permissionError, { color: theme.danger }]}>
              Não foi possível verificar a permissão da câmera.
            </Text> : null}
            <Action label="Voltar para colar o convite" onPress={close} secondary />
          </ScrollView>
        )}
        <Pressable accessibilityRole="button" accessibilityLabel="Fechar leitor" onPress={close}
          style={[styles.close, { top: insets.top + 8, right: insets.right + 12,
            backgroundColor: cameraVisible ? 'rgba(5,8,16,0.78)' : theme.elevated }]}>
          <SarauIcon name="close" color={cameraVisible ? '#FFFFFF' : theme.ink} />
        </Pressable>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  ask: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', gap: 12, paddingHorizontal: 22 },
  title: { fontSize: 18, fontWeight: '700', textAlign: 'center' },
  permissionError: { textAlign: 'center', fontSize: 13 },
  cameraGuide: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12 },
  frame: { borderRadius: 24, borderCurve: 'continuous', borderWidth: 2, borderColor: 'rgba(255,255,255,0.90)' },
  hint: { color: '#FFFFFF', fontWeight: '600', textAlign: 'center', paddingHorizontal: 14, paddingVertical: 8,
    backgroundColor: 'rgba(5,8,16,0.78)', borderRadius: 12, maxWidth: '85%' },
  close: { position: 'absolute', width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
});
