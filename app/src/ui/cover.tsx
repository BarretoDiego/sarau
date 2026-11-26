import { memo, useMemo } from 'react';
import { StyleSheet, View, useColorScheme } from 'react-native';
import { Image } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import { deriveArtworkPalette, type ArtworkPalette } from '../vendor/vitrola/artwork-palette';
import { hashSeed } from '../engine/demo-peaks';

/** Paleta derivada da capa (mesma função do Vitrola, semente = coverSeed). */
export function usePaletteFor(seed: string | undefined): ArtworkPalette {
  const scheme = useColorScheme() === 'light' ? 'light' : 'dark';
  return useMemo(() => deriveArtworkPalette(seed ? { coverArt: seed } : null, scheme), [seed, scheme]);
}

/**
 * Capa: imagem do servidor quando houver; senão uma capa gerada a partir da semente
 * (gradiente da paleta + formas determinísticas), usada no DEMO_MODE e como placeholder.
 */
export const Cover = memo(function Cover({ seed, uri, size, round = false }: { seed: string; uri?: string; size: number; round?: boolean }) {
  const palette = deriveArtworkPalette({ coverArt: seed }, 'dark');
  const h = hashSeed(seed);
  const shapes = useMemo(() => Array.from({ length: 3 }, (_, i) => ({
    size: size * (0.35 + (((h >>> (i * 5)) & 31) / 31) * 0.5),
    left: (((h >>> (i * 7 + 3)) & 63) / 63) * size * 0.7 - size * 0.15,
    top: (((h >>> (i * 6 + 11)) & 63) / 63) * size * 0.7 - size * 0.15,
    opacity: 0.25 + i * 0.12,
  })), [h, size]);
  return (
    <View style={{ width: size, height: size, borderRadius: round ? size / 2 : Math.min(size * 0.16, 18), overflow: 'hidden', borderCurve: 'continuous' }}
      accessible={false} importantForAccessibility="no-hide-descendants">
      <LinearGradient colors={[palette.glow, palette.hero[0], palette.hero[2]]} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={StyleSheet.absoluteFill} />
      {shapes.map((shape, i) => (
        <View key={i} style={{
          position: 'absolute', width: shape.size, height: shape.size, left: shape.left, top: shape.top,
          borderRadius: i === 1 ? shape.size * 0.18 : shape.size / 2, backgroundColor: i === 0 ? palette.accent : palette.ink, opacity: shape.opacity,
        }} />
      ))}
      {uri ? <Image source={{ uri }} style={StyleSheet.absoluteFill} contentFit="cover" cachePolicy="disk" transition={120} accessible={false} /> : null}
    </View>
  );
});
