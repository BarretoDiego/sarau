// Vendored from apps/discoteca/expo-client/src/ui/theme.tsx — keep in sync until extracted to a shared package
// Sarau change: storage key 'sarau.theme' (was 'discoteca.theme').
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import * as SecureStore from 'expo-secure-store';
import { Appearance, Pressable, StyleSheet, Text, View } from 'react-native';
import { usePalette } from './primitives';

export type ThemeMode = 'system' | 'dark' | 'light';
const storageKey = 'sarau.theme';
const options: { id: ThemeMode; label: string }[] = [
  { id: 'system', label: 'Sistema' },
  { id: 'dark', label: 'Escuro' },
  { id: 'light', label: 'Claro' },
];
const ThemeContext = createContext<{ mode: ThemeMode; select: (mode: ThemeMode) => void }>({ mode: 'system', select: () => {} });

function apply(mode: ThemeMode) {
  Appearance.setColorScheme(mode === 'system' ? 'unspecified' : mode);
}

/** Lets the user force dark or light; "Sistema" follows the device. */
export function ThemeProvider({ children }: { children: ReactNode }) {
  const [mode, setMode] = useState<ThemeMode>('system');
  const changed = useRef(false);
  const write = useRef(Promise.resolve());

  useEffect(() => {
    let live = true;
    void SecureStore.getItemAsync(storageKey).then(value => {
      if (!live || changed.current || (value !== 'dark' && value !== 'light')) return;
      setMode(value);
      apply(value);
    }).catch(() => {});
    return () => { live = false; };
  }, []);

  function select(next: ThemeMode) {
    changed.current = true;
    setMode(next);
    apply(next);
    write.current = write.current.then(() => SecureStore.setItemAsync(storageKey, next)).catch(() => {});
  }
  return <ThemeContext.Provider value={{ mode, select }}>{children}</ThemeContext.Provider>;
}

export function ThemePicker() {
  const palette = usePalette();
  const { mode, select } = useContext(ThemeContext);
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel="Tema" style={styles.choices}>
      {options.map(option => {
        const selected = mode === option.id;
        return (
          <Pressable key={option.id} accessibilityRole="radio" accessibilityLabel={option.label}
            accessibilityState={{ checked: selected }} onPress={() => select(option.id)}
            style={({ pressed }) => [styles.choice, {
              backgroundColor: selected ? palette.accentSoft : palette.elevated,
              borderColor: selected ? palette.accent : palette.border, opacity: pressed ? 0.72 : 1,
            }]}>
            <Text style={{ color: palette.ink, fontWeight: selected ? '800' : '600' }}>{option.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  choices: { flexDirection: 'row', gap: 8 },
  choice: { flex: 1, minHeight: 48, borderWidth: 1, borderRadius: 14, borderCurve: 'continuous', alignItems: 'center', justifyContent: 'center' },
});
