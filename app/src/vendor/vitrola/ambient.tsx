// Vendored from apps/discoteca/expo-client/src/ui/ambient.tsx — keep in sync until extracted to a shared package
// Sarau change: AmbientGlow takes the palette as a prop (Vitrola reads it from its media library via
// useAmbientPalette) and accepts a height, so a screen can paint a palette blended from two decks.
import { Platform, StyleSheet, View, useColorScheme, useWindowDimensions } from 'react-native';
import { diagonalEnd } from './gradient';
import { LinearGradient } from 'expo-linear-gradient';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { hexToRgb, type ArtworkPalette } from './artwork-palette';
import { usePalette } from './primitives';

/** rgba() string from a #hex color, for gradient stops that fade to transparent. */
export function alpha(hex: string, opacity: number): string {
  const { r, g, b } = hexToRgb(hex);
  return `rgba(${r},${g},${b},${opacity})`;
}

/**
 * Soft artwork-colored glow at the top of a screen that fades into the app background.
 * Screens sit below the status bar, so the glow starts one inset higher and matches the
 * copy painted behind the status bar by `extendsUnderStatusBar` on the app root.
 */
export function AmbientGlow({ palette, extendsUnderStatusBar = false, height = 480 }: {
  palette: ArtworkPalette;
  extendsUnderStatusBar?: boolean;
  height?: number;
}) {
  const insets = useSafeAreaInsets();
  const theme = usePalette();
  const light = useColorScheme() === 'light';
  const { width } = useWindowDimensions();
  const [top, middle] = palette.hero;
  const diagonal = diagonalEnd(width, height, Platform.OS === 'android');
  return (
    <View pointerEvents="none" style={[styles.glow, { height, top: extendsUnderStatusBar ? 0 : -insets.top }]}>
      <LinearGradient
        colors={[alpha(top, light ? 0.85 : 0.95), alpha(middle, light ? 0.45 : 0.5), alpha(theme.background, 0)]}
        locations={[0, 0.45, 1]}
        style={StyleSheet.absoluteFill}
      />
      <LinearGradient
        // Diagonal from the top-right corner; it must be fully transparent by the midpoint of the
        // axis, otherwise the bottom-right corner keeps some color and the box edge shows as a seam.
        colors={[alpha(palette.glow, light ? 0.14 : 0.24), alpha(palette.glow, 0)]}
        locations={[0, 0.5]}
        start={{ x: 1, y: 0 }}
        end={diagonal}
        style={StyleSheet.absoluteFill}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  glow: { position: 'absolute', left: 0, right: 0 },
});

