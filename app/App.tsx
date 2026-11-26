import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, BackHandler, Linking, StyleSheet, View, useColorScheme, useWindowDimensions } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { SettingsProvider } from './src/config/settings';
import { EngineProvider, useEngine } from './src/engine';
import { loadNativeModule } from './src/engine/native-engine';
import { LibraryProvider, useLibrary } from './src/library/provider';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { CodeScreen } from './src/modes/code/CodeScreen';
import { DjScreen } from './src/modes/dj/DjScreen';
import { InstrumentsScreen } from './src/modes/instruments/InstrumentsScreen';
import { InstrumentSessionProvider } from './src/modes/instruments/instrument-session';
import { PadsScreen } from './src/modes/pads/PadsScreen';
import { StudioScreen } from './src/modes/studio/StudioScreen';
import { parseDeepLink, resolveTrackDeepLink } from './src/nav/deep-link';
import { RouterProvider, useRouter, type Route } from './src/nav/router';
import { HomeScreen } from './src/screens/HomeScreen';
import { PairingScreen } from './src/screens/PairingScreen';
import { SettingsScreen } from './src/screens/SettingsScreen';
import { DialogHost, showDialog } from './src/ui/dialog';
import { RecordingFrame } from './src/ui/recording-indicator';
import { usePalette } from './src/vendor/vitrola/primitives';
import { ThemeProvider } from './src/vendor/vitrola/theme';

const SCREENS: Record<Route, () => React.JSX.Element> = {
  home: HomeScreen,
  dj: DjScreen,
  pads: PadsScreen,
  studio: StudioScreen,
  code: CodeScreen,
  instruments: InstrumentsScreen,
  settings: SettingsScreen,
  pairing: PairingScreen,
};
const AUDIO_MODES = new Set<Route>(['dj', 'pads', 'studio', 'code', 'instruments']);

function PlaybackBoundary() {
  const engine = useEngine();
  const { route, back, stack } = useRouter();
  const native = useMemo(() => engine.kind === 'native' ? loadNativeModule() : null, [engine]);
  const previous = useRef(route);
  const silence = useCallback(() => {
    if (native) {
      const result = native.silence?.() ?? native.command('{"type":"silence"}', -1);
      if (result === 0) return;
      native.command('{"type":"patternStopAll"}', -1);
    }
    for (const deck of [0, 1, 2, 3] as const) {
      engine.scratchEnd(deck);
      engine.jog(deck, 0);
      engine.pause(deck);
    }
  }, [engine, native]);

  useEffect(() => {
    const last = previous.current;
    previous.current = route;
    if (last !== route && AUDIO_MODES.has(last)) silence();
  }, [route, silence]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'background' && AUDIO_MODES.has(previous.current)) silence();
    });
    return () => subscription.remove();
  }, [silence]);

  useEffect(() => {
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (stack.length < 2) return false;
      back();
      return true;
    });
    return () => subscription.remove();
  }, [stack.length, back]);
  return null;
}

/** Liga links `sarau://` (inclusive "Mixar no Sarau"/"Samplear no Sarau" vindos do Vitrola) às telas. */
function DeepLinks() {
  const library = useLibrary();
  const { go, send, route } = useRouter();
  const initialHandled = useRef(false);
  const requests = useRef(0);
  const routeRevision = useRef({ route, value: 0 });
  if (routeRevision.current.route !== route) {
    routeRevision.current = { route, value: routeRevision.current.value + 1 };
  }

  useEffect(() => {
    const handle = async (raw: string | null) => {
      const link = parseDeepLink(raw);
      if (!link) return;
      const request = ++requests.current;
      const revision = routeRevision.current.value;
      if (link.kind === 'open') return go(link.screen);
      if (link.kind === 'pair') return send({ kind: 'pair', uri: link.uri });
      const isCurrent = () => request === requests.current && revision === routeRevision.current.value;
      const result = await resolveTrackDeepLink(link, library.demo || Boolean(library.vitrola), library.songById, isCurrent);
      if (!result || !isCurrent()) return;

      const open = (target: Route) => {
        if (isCurrent()) go(target);
      };
      if (result.kind === 'connect-vitrola') {
        void showDialog({ title: 'Conecte o Vitrola', message: 'Pareie o Vitrola no Sarau e abra o link novamente para usar a faixa.', actions: [
          { label: 'Agora não', style: 'cancel' },
          { label: 'Abrir Conexões', style: 'primary', onPress: () => open('pairing') },
        ] });
      } else if (result.kind === 'track-unavailable') {
        const mode = result.screen === 'dj' ? 'DJ' : 'Pads';
        void showDialog({ title: 'Faixa indisponível', message: 'Não foi possível abrir essa faixa do Vitrola. Escolha outra na biblioteca.', actions: [
          { label: 'Fechar', style: 'cancel' },
          ...(routeRevision.current.route === result.screen ? [] : [
            { label: `Abrir ${mode}`, style: 'primary' as const, onPress: () => open(result.screen) },
          ]),
        ] });
      } else {
        send(result);
      }
    };
    if (!library.ready) return;
    if (!initialHandled.current) {
      initialHandled.current = true;
      const request = requests.current;
      const revision = routeRevision.current.value;
      void Linking.getInitialURL().then(url => {
        if (request === requests.current && revision === routeRevision.current.value) return handle(url ?? null);
      }).catch(() => {});
    }
    const sub = Linking.addEventListener('url', event => void handle(event.url));
    return () => sub.remove();
  }, [library, go, send]);
  return null;
}

/** Os modos mantêm seu estado durante a sessão, inclusive ao voltar para o seletor. */
function Navigator() {
  const { route: top, stack } = useRouter();
  const theme = usePalette();
  const scheme = useColorScheme();
  const { width, height } = useWindowDimensions();
  const [visitedModes, setVisitedModes] = useState<Route[]>([]);
  useEffect(() => {
    if (AUDIO_MODES.has(top)) {
      setVisitedModes(current => current.includes(top) ? current : [...current, top]);
    }
  }, [top]);
  const screens = new Set([...stack, ...visitedModes]);
  return (
    <View style={[styles.root, { backgroundColor: theme.background }]}>
      <StatusBar style={scheme === 'light' ? 'dark' : 'light'} hidden={top === 'dj' && width > height} />
      <RecordingFrame route={top}>
        {Array.from(screens, route => {
          const Screen = SCREENS[route];
          return (
            <View key={route} style={[StyleSheet.absoluteFill, { display: route === top ? 'flex' : 'none' }]} importantForAccessibility={route === top ? 'auto' : 'no-hide-descendants'}>
              <Screen />
            </View>
          );
        })}
      </RecordingFrame>
    </View>
  );
}

export default function App() {
  return (
    <GestureHandlerRootView style={styles.root}>
    <SafeAreaProvider>
      <ThemeProvider>
        <EngineProvider>
          <SettingsProvider>
            <LibraryProvider>
              <RouterProvider>
                <InstrumentSessionProvider>
                  <PlaybackBoundary />
                  <DeepLinks />
                  <Navigator />
                  <DialogHost />
                </InstrumentSessionProvider>
              </RouterProvider>
            </LibraryProvider>
          </SettingsProvider>
        </EngineProvider>
      </ThemeProvider>
    </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
});
