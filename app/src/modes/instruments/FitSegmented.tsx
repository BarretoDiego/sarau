import { Pressable, StyleSheet, Text, View } from 'react-native';
import { hapticSelection } from '../../vendor/vitrola/haptics';
import { usePalette } from '../../vendor/vitrola/primitives';

/**
 * Abas segmentadas dos Instrumentos que não cortam com fonte grande: o rótulo encolhe até 80 %
 * antes de qualquer reticência e a aba cresce na altura. A barra reserva largura suficiente
 * (`keysToolbarRows`), então o encolhimento é só a última defesa.
 */
export function FitSegmented<T extends string>({ options, value, onChange, label }: {
  options: readonly { id: T; label: string }[];
  value: T | null;
  onChange: (id: T) => void;
  label: string;
}) {
  const theme = usePalette();
  return (
    <View accessibilityRole="tablist" accessibilityLabel={label} style={[styles.segmented, { backgroundColor: theme.elevated, borderColor: theme.border }]}>
      {options.map(option => {
        const selected = option.id === value;
        return (
          <Pressable key={option.id} accessibilityRole="tab" accessibilityState={{ selected }} accessibilityLabel={option.label}
            onPress={() => { hapticSelection(); onChange(option.id); }}
            style={[styles.segment, selected && { backgroundColor: theme.accent }]}>
            <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.8}
              style={[styles.text, { color: selected ? theme.accentInk : theme.ink, fontWeight: selected ? '800' : '600' }]}>
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  segmented: { flexDirection: 'row', borderRadius: 12, borderCurve: 'continuous', borderWidth: StyleSheet.hairlineWidth, padding: 3, gap: 3 },
  segment: { flex: 1, minWidth: 0, minHeight: 38, borderRadius: 9, borderCurve: 'continuous', alignItems: 'center', justifyContent: 'center', paddingHorizontal: 6, paddingVertical: 4 },
  text: { fontSize: 13, textAlign: 'center' },
});
