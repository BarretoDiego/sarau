import type { ReactNode } from 'react';
import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AmbientGlow } from '../vendor/vitrola/ambient';
import type { ArtworkPalette } from '../vendor/vitrola/artwork-palette';
import { GlassSurface } from '../vendor/vitrola/glass';
import { usePalette } from '../vendor/vitrola/primitives';
import { useRouter } from '../nav/router';
import { SarauIcon } from './icons';

/** Fundo do app + brilho ambiente da paleta (capa de um deck, mistura dos dois, kit ou projeto). */
export function Screen({ palette, children, glowHeight }: { palette: ArtworkPalette; children: ReactNode; glowHeight?: number }) {
  const theme = usePalette();
  return (
    <View style={[styles.root, { backgroundColor: theme.background }]}>
      <AmbientGlow palette={palette} extendsUnderStatusBar height={glowHeight} />
      {children}
    </View>
  );
}

/** Barra superior de vidro (chrome) com voltar, título e ações. */
export function TopBar({ title, subtitle, right, compact, stackedActions, style }: {
  title: string; subtitle?: string; right?: ReactNode; compact?: boolean; stackedActions?: boolean; style?: StyleProp<ViewStyle>;
}) {
  const theme = usePalette();
  const { back, stack } = useRouter();
  const insets = useSafeAreaInsets();
  const heading = (
    <>
      {stack.length > 1 ? (
        <Pressable accessibilityRole="button" accessibilityLabel="Voltar" onPress={back} hitSlop={8} style={styles.back}>
          <SarauIcon name="back" color={theme.ink} size={20} />
        </Pressable>
      ) : null}
      <View style={styles.titles}>
        <Text accessibilityRole="header" style={[styles.title, { color: theme.ink }]} numberOfLines={1}>{title}</Text>
        {subtitle ? <Text style={[styles.subtitle, { color: theme.muted }]} numberOfLines={1}>{subtitle}</Text> : null}
      </View>
    </>
  );
  return (
    <GlassSurface style={[styles.bar, stackedActions && styles.stackedBar,
      { marginTop: insets.top + 4, marginLeft: insets.left + 8, marginRight: insets.right + 8, minHeight: compact ? 44 : 52 }, style]}>
      {stackedActions ? <View style={styles.headingRow}>{heading}</View> : heading}
      {right}
    </GlassSurface>
  );
}

/** Selo "Modo demonstração" para deixar claro que não há áudio nem servidor. */
export function DemoBadge() {
  const theme = usePalette();
  return (
    <View style={[styles.badge, { backgroundColor: theme.accentSoft, borderColor: theme.accent }]} accessibilityLabel="Modo demonstração, sem áudio">
      <Text style={{ color: theme.ink, fontSize: 11, fontWeight: '800' }}>DEMO</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, overflow: 'hidden' },
  bar: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 10, paddingVertical: 4, borderRadius: 18 },
  stackedBar: { flexDirection: 'column', alignItems: 'stretch', gap: 2 },
  headingRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  back: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  titles: { flex: 1, minWidth: 0 },
  title: { fontSize: 17, fontWeight: '800', letterSpacing: -0.3 },
  subtitle: { fontSize: 12, fontWeight: '600' },
  badge: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 8, borderWidth: 1 },
});
