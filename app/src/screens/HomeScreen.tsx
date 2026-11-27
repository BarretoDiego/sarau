import { Image, type ImageSource } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withSpring } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useEngine } from '../engine';
import { useLibrary } from '../library/provider';
import { useRouter } from '../nav/router';
import { SERVER_NAME } from '../pairing/health';
import { usePaletteFor } from '../ui/cover';
import { SarauIcon } from '../ui/icons';
import { useFormFactor } from '../ui/layout';
import { DemoBadge, Screen } from '../ui/screen';
import { hapticSelection } from '../vendor/vitrola/haptics';
import { usePalette } from '../vendor/vitrola/primitives';

type Mode = {
  route: 'dj' | 'pads' | 'studio';
  title: string;
  detail: string;
  accent: string;
  colors: [string, string, string];
  image: ImageSource;
};

const DJ: Mode = {
  route: 'dj', title: 'DJ', detail: 'Dois decks e mixer', accent: '#ACF3E6',
  colors: ['#132F32', '#0D262B', '#0B171E'], image: require('../../assets/modes/dj.webp'),
};
const PADS: Mode = {
  route: 'pads', title: 'Pads', detail: 'Sampler e batidas', accent: '#FFD2AC',
  colors: ['#432B21', '#2B1D1D', '#17181E'], image: require('../../assets/modes/pads.webp'),
};
const STUDIO: Mode = {
  route: 'studio', title: 'Estúdio', detail: 'Prévia de arranjo', accent: '#E1CBFF',
  colors: ['#33244A', '#221C39', '#171828'], image: require('../../assets/modes/studio.webp'),
};

export function HomeScreen() {
  const theme = usePalette();
  const insets = useSafeAreaInsets();
  const { go } = useRouter();
  const library = useLibrary();
  const engine = useEngine();
  const { width, height } = useFormFactor();
  const palette = usePaletteFor('sarau-studio-graphite');
  const usableWidth = width - insets.left - insets.right;
  const usableHeight = height - insets.top - insets.bottom;
  const spacious = usableWidth >= 760 && usableHeight >= 560;
  const sideGutter = spacious ? 28 : 16;
  const contentWidth = Math.max(0, Math.min(usableWidth - sideGutter * 2, spacious ? 1180 : 1050));
  const wide = contentWidth >= 630;
  const sideWidth = wide ? Math.round(contentWidth * (spacious ? 0.46 : 0.42)) : contentWidth;
  const tileWidth = Math.max(0, Math.floor((sideWidth - 12) / 2));
  const sideTileHeight = spacious ? Math.min(360, Math.round(usableHeight * 0.44)) : wide ? 130 : 152;
  const heroHeight = spacious ? sideTileHeight + 144 : wide ? Math.max(188, Math.min(239, usableHeight - 138)) : 224;
  const paired = Number(Boolean(library.vitrola)) + Number(Boolean(library.server));

  return (
    <Screen palette={palette} glowHeight={spacious ? Math.round(usableHeight * 0.66) : 260}>
      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={[styles.content, {
        paddingTop: insets.top + (spacious ? 24 : 12), paddingBottom: insets.bottom + 20,
        paddingLeft: insets.left + sideGutter, paddingRight: insets.right + sideGutter,
      }]}>
        <View style={[styles.header, { width: contentWidth }]}>
          <Text accessibilityRole="header" style={[styles.brand, { color: theme.ink }]}>Sarau</Text>
          {library.demo ? <DemoBadge /> : null}
          <Pressable accessibilityRole="button" accessibilityLabel="Ajustes" onPress={() => go('settings')}
            style={({ pressed }) => [styles.gear, { backgroundColor: theme.surface, borderColor: theme.border, opacity: pressed ? 0.7 : 1 }]}>
            <SarauIcon name="settings" color={theme.ink} size={21} />
          </Pressable>
        </View>
        <View style={[styles.modes, { width: contentWidth }, wide && styles.horizontal]}>
          <ModeTile mode={DJ} hero width={wide ? contentWidth - sideWidth - 12 : contentWidth}
            height={heroHeight} onOpen={() => go('dj')} />
          <View style={[styles.side, { width: sideWidth }]}>
            <View style={styles.horizontal}>
              <ModeTile mode={PADS} width={tileWidth} height={sideTileHeight} onOpen={() => go('pads')} />
              <ModeTile mode={STUDIO} width={tileWidth} height={sideTileHeight} onOpen={() => go('studio')} />
            </View>
            <Pressable accessibilityRole="button" accessibilityLabel="Código, padrões e editor de nós"
              onPress={() => { hapticSelection(); go('code'); }}
              style={({ pressed }) => [styles.modeLink, { borderColor: theme.border, backgroundColor: theme.surface, opacity: pressed ? 0.75 : 1 }]}>
              <View style={[styles.codeIcon, { backgroundColor: theme.accentSoft }]}>
                <SarauIcon name="code" color={theme.accent} size={22} />
              </View>
              <View style={styles.grow}>
                <Text style={[styles.linkTitle, { color: theme.ink }]}>Código</Text>
                <Text style={[styles.linkDetail, { color: theme.muted }]}>Padrões e editor de nós</Text>
              </View>
              <SarauIcon name="chevronRight" color={theme.muted} size={19} />
            </Pressable>
            <Pressable accessibilityRole="button" accessibilityLabel="Instrumentos, teclas, cordas e bateria"
              onPress={() => { hapticSelection(); go('instruments'); }}
              style={({ pressed }) => [styles.modeLink, { borderColor: theme.border, backgroundColor: theme.surface, opacity: pressed ? 0.75 : 1 }]}>
              <View style={[styles.codeIcon, { backgroundColor: theme.accentSoft }]}>
                <SarauIcon name="instruments" color={theme.accent} size={22} />
              </View>
              <View style={styles.grow}>
                <Text style={[styles.linkTitle, { color: theme.ink }]}>Instrumentos</Text>
                <Text style={[styles.linkDetail, { color: theme.muted }]}>Teclas, cordas e bateria</Text>
              </View>
              <SarauIcon name="chevronRight" color={theme.muted} size={19} />
            </Pressable>
          </View>
        </View>
        {!library.demo || engine.kind !== 'native' ? <View style={[styles.connections, { width: contentWidth, borderColor: theme.border }]}>
          {!library.demo && library.ready ? (
            <Pressable accessibilityRole="button"
              accessibilityLabel={paired ? `Conexões, ${paired} de 2 servidores pareados` : `Conectar Vitrola e ${SERVER_NAME}`}
              onPress={() => go('pairing')} style={({ pressed }) => [styles.connectionButton, { backgroundColor: pressed ? theme.elevated : theme.surface, borderColor: theme.border }]}>
              <SarauIcon name="server" color={paired ? theme.online : theme.accent} size={19} />
              <View style={styles.grow}>
                <Text style={[styles.linkTitle, { color: theme.ink }]}>{paired ? 'Conexões' : 'Conectar servidores'}</Text>
                <Text style={[styles.linkDetail, { color: theme.muted }]}>
                  {paired ? [library.vitrola && 'Vitrola', library.server && SERVER_NAME].filter(Boolean).join(' · ') : `Vitrola e ${SERVER_NAME}`}
                </Text>
              </View>
              <SarauIcon name="chevronRight" color={theme.muted} size={15} />
            </Pressable>
          ) : null}
          {engine.kind === 'native' ? null : (
            <Text style={[styles.linkDetail, { color: theme.muted, paddingHorizontal: 4 }]}>
              {library.demo ? 'Demonstração sem áudio' : 'Áudio indisponível nesta instalação'}
            </Text>
          )}
        </View> : null}
      </ScrollView>
    </Screen>
  );
}

function ModeTile({ mode, width, height, hero, onOpen }: { mode: Mode; width: number; height: number; hero?: boolean; onOpen: () => void }) {
  const reducedMotion = useReducedMotion();
  const press = useSharedValue(0);
  const surface = useAnimatedStyle(() => ({
    transform: [{ scale: 1 - press.value * 0.018 }],
  }));
  const art = useAnimatedStyle(() => ({
    transform: [{ perspective: 700 }, { rotateX: `${press.value * 5}deg` }, { rotateY: `${press.value * -5}deg` }, { translateY: press.value * 3 }],
  }));
  const animate = (value: number) => {
    if (!reducedMotion) press.value = withSpring(value, { damping: 17, stiffness: 260 });
  };
  const artWidth = hero ? Math.min(height >= 325 ? 560 : 420, width * 0.9) : width * 1.03;
  const artHeight = artWidth * 0.8;
  return (
    <Animated.View style={[styles.tileFrame, { width, minHeight: height }, surface]}>
      <Pressable accessibilityRole="button" accessibilityLabel={`${mode.title}. ${mode.detail}`}
        onPressIn={() => animate(1)} onPressOut={() => animate(0)}
        onPress={() => { hapticSelection(); onOpen(); }}
        style={[styles.tile, { minHeight: height, borderColor: `${mode.accent}2B`, backgroundColor: mode.colors[2] }]}>
        <LinearGradient colors={mode.colors} start={{ x: 0.75, y: 0 }} end={{ x: 0.38, y: 1 }} style={StyleSheet.absoluteFill} />
        <Animated.View pointerEvents="none" importantForAccessibility="no-hide-descendants" style={[styles.art, {
          width: artWidth, height: artHeight, right: hero ? -artWidth * 0.035 : -artWidth * 0.03,
          top: hero ? (height - artHeight) * 0.65 - 18 : (height > artHeight * 1.25 ? height * 0.18 : -artHeight * 0.13),
        }, art]}>
          <Image source={mode.image} contentFit="contain" style={StyleSheet.absoluteFill} accessible={false} />
        </Animated.View>
        <LinearGradient colors={['transparent', `${mode.colors[2]}E8`, mode.colors[2]]} locations={[0.24, 0.84, 1]}
          style={StyleSheet.absoluteFill} pointerEvents="none" />
        <View style={styles.tileFoot}>
          <View style={styles.grow}>
            <Text style={[styles.tileTitle, hero && styles.heroTitle]}>{mode.title}</Text>
            <Text style={[styles.tileDetail, { color: mode.accent }]}>{mode.detail}</Text>
          </View>
          <View style={styles.open}>
            <SarauIcon name="chevronRight" color={mode.accent} size={19} />
          </View>
        </View>
      </Pressable>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  content: { alignItems: 'center', gap: 14 },
  header: { minHeight: 46, flexDirection: 'row', alignItems: 'center', gap: 10 },
  brand: { flex: 1, fontSize: 34, fontWeight: '800', letterSpacing: -1.7, includeFontPadding: false },
  gear: { width: 44, height: 44, borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, alignItems: 'center', justifyContent: 'center' },
  modes: { gap: 12 },
  side: { gap: 12 },
  horizontal: { flexDirection: 'row', gap: 12 },
  grow: { flex: 1, minWidth: 0 },
  tileFrame: { borderRadius: 19, boxShadow: '0 7px 19px rgba(5, 8, 16, 0.19)' },
  tile: { flexGrow: 1, borderRadius: 19, borderCurve: 'continuous', borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden', justifyContent: 'flex-end' },
  art: { position: 'absolute' },
  tileFoot: { flexDirection: 'row', alignItems: 'flex-end', padding: 14, gap: 4 },
  tileTitle: { color: '#F5F6FA', fontSize: 21, fontWeight: '800', letterSpacing: -0.65, includeFontPadding: false },
  heroTitle: { fontSize: 37, fontWeight: '800', letterSpacing: -1.6 },
  tileDetail: { fontSize: 12, fontWeight: '600', marginTop: 3 },
  open: { width: 22, height: 22, alignItems: 'center', justifyContent: 'center' },
  modeLink: { minHeight: 55, flexDirection: 'row', alignItems: 'center', gap: 10, padding: 8, paddingRight: 13, borderWidth: StyleSheet.hairlineWidth, borderRadius: 13 },
  codeIcon: { width: 38, height: 38, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  linkTitle: { fontWeight: '800', fontSize: 15 },
  linkDetail: { fontWeight: '600', fontSize: 12 },
  connections: { alignItems: 'stretch', gap: 10 },
  connectionButton: { minHeight: 54, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12,
    paddingVertical: 8, borderRadius: 13, borderWidth: StyleSheet.hairlineWidth },
});
