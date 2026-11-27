/**
 * Indicador global de gravação. O master é um só e a gravação continua entre modos (dá para gravar
 * Pads e Instrumentos na mesma tomada), então ela nunca pode sumir da tela: onde não há botão
 * Gravar, uma faixa fixa no topo mostra o modo, o tempo e um botão Parar. A tomada de
 * Instrumentos usa seu próprio controle quando também é dona da gravação do master.
 *
 * A faixa ocupa a área segura do topo e empurra as telas para baixo (o inset do topo cresce), em
 * vez de cobrir a barra de cada tela. Também avisa quando uma gravação termina sozinha (app em
 * segundo plano, limite do WAV, falha), assim que o app volta para a frente.
 */
import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import { Animated, AppState, Pressable, StyleSheet, Text, View } from 'react-native';
import { useReducedMotion } from 'react-native-reanimated';
import { SafeAreaInsetsContext, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useEngine } from '../engine';
import type { RecordingEnded } from '../engine/types';
import { useInstruments } from '../modes/instruments/instrument-session';
import type { Route } from '../nav/router';
import { usePalette } from '../vendor/vitrola/primitives';
import { alertDialog } from './dialog';
import { SarauIcon } from './icons';
import { alertRecordingSaved, RECORD_RED, stopMasterRecording, useMasterRecording, useRecordingClock } from './record-button';
import { formatElapsed, recordingEndedMessage, recordingModeLabel, spokenElapsed } from './recording-text';

/** Telas com o próprio botão Gravar (que já mostra o tempo e para a gravação). */
const OWN_RECORD_BUTTON = new Set<Route>(['dj', 'pads', 'studio', 'code']);
const BAR_HEIGHT = 52;

export function RecordingFrame({ route, children }: { route: Route; children: ReactNode }) {
  const recording = useMasterRecording();
  const insets = useSafeAreaInsets();
  const take = useInstruments();
  const ownTake = route === 'instruments' && recording?.label === 'instrumentos' && (take.recording || take.takeBusy);
  const banner = Boolean(recording) && !ownTake && !OWN_RECORD_BUTTON.has(route);
  const shifted = useMemo(() => banner ? { ...insets, top: insets.top + BAR_HEIGHT } : insets, [banner, insets]);
  return (
    <View style={styles.frame}>
      <SafeAreaInsetsContext.Provider value={shifted}>{children}</SafeAreaInsetsContext.Provider>
      {banner ? <RecordingBanner /> : null}
      <RecordingNotices />
    </View>
  );
}

function RecordingBanner() {
  const theme = usePalette();
  const engine = useEngine();
  const insets = useSafeAreaInsets();
  const recording = useMasterRecording();
  const elapsedMs = useRecordingClock(recording);
  const reducedMotion = useReducedMotion();
  const pulse = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    if (reducedMotion) { pulse.setValue(1); return; }
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(pulse, { toValue: 0.25, duration: 700, useNativeDriver: true }),
      Animated.timing(pulse, { toValue: 1, duration: 700, useNativeDriver: true }),
    ]));
    loop.start();
    return () => loop.stop();
  }, [pulse, reducedMotion]);

  if (!recording) return null;
  const mode = recordingModeLabel(recording.label);
  return (
    <View style={[styles.banner, {
      height: insets.top + BAR_HEIGHT, paddingTop: insets.top, paddingLeft: insets.left + 12, paddingRight: insets.right + 12,
      backgroundColor: theme.background, borderBottomColor: RECORD_RED,
    }]}>
      <View style={[styles.pill, { borderColor: RECORD_RED }]}>
        <View accessible accessibilityRole="text" accessibilityLabel={`Gravando, ${mode}, ${spokenElapsed(elapsedMs)}`} style={styles.status}>
          <Animated.View style={[styles.dot, { opacity: pulse }]} />
          <Text style={[styles.label, { color: theme.ink }]} numberOfLines={1}>Gravando · {mode}</Text>
          <Text style={[styles.time, { color: theme.ink }]}>{formatElapsed(elapsedMs)}</Text>
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel="Parar gravação"
          onPress={() => { void stopMasterRecording(engine); }}
          style={({ pressed }) => [styles.stop, { backgroundColor: RECORD_RED, opacity: pressed ? 0.75 : 1 }]}>
          <SarauIcon name="stop" color="#fff" size={13} />
          <Text style={styles.stopText}>Parar</Text>
        </Pressable>
      </View>
    </View>
  );
}

/** Avisa, com o app em primeiro plano, as gravações que terminaram sozinhas. */
function RecordingNotices() {
  const engine = useEngine();
  useEffect(() => {
    const queue: RecordingEnded[] = [];
    const show = () => {
      if (AppState.currentState !== 'active') return;
      for (const ended of queue.splice(0)) {
        const { title, message } = recordingEndedMessage(ended);
        if (ended.reason === 'failed') void alertDialog(title, message);
        else alertRecordingSaved(ended.result, title, message);
      }
    };
    const unsubscribe = engine.subscribeRecordingEnded?.(ended => { queue.push(ended); show(); });
    const appState = AppState.addEventListener('change', state => { if (state === 'active') show(); });
    return () => {
      unsubscribe?.();
      appState.remove();
    };
  }, [engine]);
  return null;
}

const styles = StyleSheet.create({
  frame: { flex: 1 },
  banner: {
    position: 'absolute', top: 0, left: 0, right: 0, alignItems: 'center', justifyContent: 'center',
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  pill: {
    minHeight: 46, maxWidth: 520, flexDirection: 'row', alignItems: 'center', gap: 10,
    paddingLeft: 12, paddingRight: 3, borderRadius: 16, borderWidth: 1, backgroundColor: 'rgba(217,45,58,0.14)',
  },
  status: { flexShrink: 1, flexDirection: 'row', alignItems: 'center', gap: 7 },
  dot: { width: 9, height: 9, borderRadius: 5, backgroundColor: RECORD_RED },
  label: { flexShrink: 1, fontSize: 13, fontWeight: '700' },
  time: { fontSize: 13, fontWeight: '800', fontVariant: ['tabular-nums'] },
  stop: { minWidth: 44, minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 10, borderRadius: 13 },
  stopText: { color: '#fff', fontSize: 13, fontWeight: '800' },
});
