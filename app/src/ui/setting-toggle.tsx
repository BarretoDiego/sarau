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
        <Switch value={value} trackColor={{ true: theme.accent, false: theme.border }} />
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 44, borderRadius: 9, paddingHorizontal: 4 },
  label: { flex: 1, fontWeight: '600' },
});
