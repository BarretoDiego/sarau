import { memo, useEffect, useState } from 'react';
import { StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native';
import { Image } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import Animated, { cancelAnimation, useAnimatedStyle, useReducedMotion, useSharedValue, withSequence, withTiming } from 'react-native-reanimated';
import type { StringVoice } from './melodic-theory';

const DECKS = {
  nylon: {
    tall: require('../../../assets/instruments/strings/nylon.webp'),
    wide: require('../../../assets/instruments/strings/nylon-wide.webp'),
  },
  steel: {
    tall: require('../../../assets/instruments/strings/steel.webp'),
    wide: require('../../../assets/instruments/strings/steel-wide.webp'),
  },
  electric: {
    tall: require('../../../assets/instruments/strings/electric.webp'),
    wide: require('../../../assets/instruments/strings/electric-wide.webp'),
  },
  bass: {
    tall: require('../../../assets/instruments/strings/bass.webp'),
    wide: require('../../../assets/instruments/strings/bass-wide.webp'),
  },
  strings: {
    tall: require('../../../assets/instruments/strings/strings.webp'),
    wide: require('../../../assets/instruments/strings/strings-wide.webp'),
  },
} as const;

const TALL_ASPECT = 1024 / 800;
const WIDE_ASPECT = 1200 / 400;

type Gauge = {
  thick: number;
  thin: number;
  dark: string;
  light: string;
};

const GAUGES: Record<StringVoice, Gauge> = {
  nylon: { thick: 3.4, thin: 1.8, dark: '#775C43', light: '#FFF0C9' },
  steel: { thick: 3.2, thin: 1.7, dark: '#74654A', light: '#FFF4D4' },
  electric: { thick: 3.0, thin: 1.6, dark: '#606B76', light: '#F2FBFF' },
  bass: { thick: 4.3, thin: 2.1, dark: '#716356', light: '#FFF0CA' },
  strings: { thick: 2.7, thin: 1.6, dark: '#827465', light: '#FFF7DF' },
};

export const StringDeckBackdrop = memo(function StringDeckBackdrop({ voice, compact }: {
  voice: StringVoice;
  compact: boolean;
}) {
  const [wideLayout, setWideLayout] = useState<boolean>();
  const wide = wideLayout ?? compact;
  const measure = ({ nativeEvent: { layout } }: LayoutChangeEvent) => {
    setWideLayout(layout.width / layout.height >= WIDE_ASPECT);
  };

  return (
    <View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants" style={styles.backdrop} onLayout={measure}>
      {/* Lock the horizontal field to the touch lanes and crop only along the strings. */}
      <View style={[styles.plate, { aspectRatio: wide ? WIDE_ASPECT : TALL_ASPECT }]}>
        <Image source={DECKS[voice][wide ? 'wide' : 'tall']} style={StyleSheet.absoluteFill}
          contentFit="contain" cachePolicy="memory-disk" />
      </View>
      <LinearGradient
        colors={['#0B101422', 'transparent', compact ? '#0B10144A' : '#0B101442']}
        locations={[0, 0.52, 1]} style={StyleSheet.absoluteFill}
      />
    </View>
  );
});

export const StringLaneArtwork = memo(function StringLaneArtwork({ voice, index, count, lit, note, accent }: {
  voice: StringVoice;
  index: number;
  count: number;
  lit: boolean;
  note: string;
  accent: string;
}) {
  const reducedMotion = useReducedMotion();
  const displacement = useSharedValue(0);
  const gauge = GAUGES[voice];
  const width = gauge.thick - (gauge.thick - gauge.thin) * (index / Math.max(1, count - 1));

  useEffect(() => {
    cancelAnimation(displacement);
    displacement.value = 0;
    if (lit && !reducedMotion) {
      displacement.value = withSequence(
        withTiming(index % 2 === 0 ? 1.4 : -1.4, { duration: 24 }),
        withTiming(index % 2 === 0 ? -0.7 : 0.7, { duration: 30 }),
        withTiming(0, { duration: 50 }),
      );
    }
    return () => cancelAnimation(displacement);
  }, [displacement, index, lit, reducedMotion]);

  const vibration = useAnimatedStyle(() => ({ transform: [{ translateX: displacement.value }] }));

  return (
    <View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants" style={styles.lane}>
      {lit ? <View style={[styles.halo, { backgroundColor: accent, width: width + 13 }]} /> : null}
      <Animated.View style={[styles.string, { width: width + (lit ? 2 : 1), backgroundColor: '#09070CE0' }, vibration]}>
        <LinearGradient
          colors={lit ? ['#BFA3F6', '#FFFFFF', '#DDC8FF', '#8765BC'] : [gauge.dark, gauge.light, gauge.light, gauge.dark]}
          locations={[0, 0.24, 0.63, 1]} start={{ x: 0, y: 0.5 }} end={{ x: 1, y: 0.5 }}
          style={[styles.tension, { width }]}
        />
      </Animated.View>
      <View style={[styles.pitch, lit && { backgroundColor: '#211A34', borderColor: accent }]}>
        <Text allowFontScaling maxFontSizeMultiplier={1.35} numberOfLines={1} style={styles.note}>{note}</Text>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  backdrop: { ...StyleSheet.absoluteFill, justifyContent: 'center', overflow: 'hidden', backgroundColor: '#181714' },
  plate: { width: '100%', flexShrink: 0 },
  lane: { ...StyleSheet.absoluteFill, alignItems: 'center', justifyContent: 'flex-end', paddingBottom: 7, paddingHorizontal: 2 },
  string: { position: 'absolute', top: 0, bottom: 14, alignItems: 'center', borderBottomLeftRadius: 2, borderBottomRightRadius: 2 },
  tension: { flex: 1, borderBottomLeftRadius: 2, borderBottomRightRadius: 2 },
  halo: { position: 'absolute', top: 0, bottom: 16, borderRadius: 5, opacity: 0.46 },
  pitch: { minWidth: 25, maxWidth: '100%', paddingHorizontal: 4, paddingVertical: 2, borderRadius: 5, borderCurve: 'continuous',
    borderWidth: 1, backgroundColor: '#17141B', borderColor: '#ECD5AF45' },
  note: { color: '#FDF3E2', fontSize: 11, lineHeight: 14, fontWeight: '800', textAlign: 'center' },
});
