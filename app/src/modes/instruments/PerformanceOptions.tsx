import type { ReactNode } from 'react';
import { ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { ControlButton } from '../../ui/controls';
import { Sheet } from '../../ui/sheet';
import { usePalette } from '../../vendor/vitrola/primitives';

export function PerformanceSheet({ title, onClose, children }: {
  title: string;
  onClose(): void;
  children: ReactNode;
}) {
  const { width, height } = useWindowDimensions();
  return <Sheet visible title={title} onClose={onClose} heightRatio={width > height ? 0.9 : 0.58}>
    <ScrollView contentContainerStyle={styles.content}>{children}</ScrollView>
  </Sheet>;
}

export function PerformanceOptions<T extends string>({ title, options, value, onChange }: {
  title: string;
  options: readonly { id: T; label: string; accessibilityLabel?: string }[];
  value?: NoInfer<T>;
  onChange(id: NoInfer<T>): void;
}) {
  const theme = usePalette();
  return <View style={[styles.group, { borderColor: theme.border, backgroundColor: theme.elevated }]}>
    <Text accessibilityRole="header" style={[styles.title, { color: theme.ink }]}>{title}</Text>
    <View style={styles.options}>
      {options.map(option => <ControlButton key={option.id} label={option.accessibilityLabel ?? `${title}: ${option.label}`}
        text={option.label} active={value === option.id} onPress={() => onChange(option.id)} style={styles.option} />)}
    </View>
  </View>;
}

const styles = StyleSheet.create({
  content: { padding: 12, gap: 10 },
  group: { gap: 8, padding: 10, borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, borderCurve: 'continuous' },
  title: { fontSize: 14, fontWeight: '800' },
  options: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  option: { flexGrow: 1 },
});
