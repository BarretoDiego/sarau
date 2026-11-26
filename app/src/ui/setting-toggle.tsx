import { Pressable, StyleSheet, Switch, Text, View } from 'react-native';
import { usePalette } from '../vendor/vitrola/primitives';

export function SettingToggle({ label, value, onChange }: {
  label: string;
  value: boolean;
  onChange: (value: boolean) => void;
}) {
  const theme = usePalette();
  return (
    <Pressable accessibilityRole="switch" accessibilityLabel={label} accessibilityState={{ checked: value }}
      onPress={() => onChange(!value)} style={({ pressed }) => [styles.row, pressed && { backgroundColor: theme.elevated }]}>
      <Text style={[styles.label, { color: theme.ink }]}>{label}</Text>
      <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        {/* Cores do tema nos dois estados: sem o verde-azulado padrão do Material no polegar. */}
        <Switch value={value} trackColor={{ true: theme.accent, false: theme.border }} ios_backgroundColor={theme.border}
          thumbColor={value ? theme.accentInk === '#FFFFFF' ? '#FFFFFF' : theme.accentSoft : theme.surface} />
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 44, borderRadius: 9, paddingHorizontal: 4 },
  label: { flex: 1, fontWeight: '600' },
});
