import { memo } from 'react';
import { StyleSheet, View } from 'react-native';
import Animated, { useAnimatedStyle, type SharedValue } from 'react-native-reanimated';
import { usePalette } from '../vendor/vitrola/primitives';

/** Medidor de nível vertical (anima só transform: scaleY, na thread de UI). */
export const VuMeter = memo(function VuMeter({ level, width = 6, height = 80, color }: { level: SharedValue<number>; width?: number; height?: number; color?: string }) {
  const theme = usePalette();
  const fill = useAnimatedStyle(() => ({ transform: [{ translateY: (height * (1 - Math.min(1, level.value))) / 2 }, { scaleY: Math.min(1, level.value) }] }));
  return (
    <View accessible={false} importantForAccessibility="no-hide-descendants" style={[styles.track, { width, height, backgroundColor: theme.elevated }]}>
      <Animated.View style={[StyleSheet.absoluteFill, { backgroundColor: color ?? theme.online }, fill]} />
    </View>
  );
});

const styles = StyleSheet.create({
  track: { borderRadius: 3, overflow: 'hidden' },
});
