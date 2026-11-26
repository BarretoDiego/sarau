// Vendored from apps/discoteca/expo-client/src/ui/haptics.ts — keep in sync until extracted to a shared package
import { Platform } from 'react-native';

type HapticsModule = typeof import('expo-haptics');

let cached: HapticsModule | null | undefined;

function getHaptics(): HapticsModule | null {
  if (Platform.OS === 'web') return null;
  if (cached !== undefined) return cached;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cached = require('expo-haptics') as HapticsModule;
  } catch {
    cached = null;
  }
  return cached;
}

export function hapticLight(): void {
  const mod = getHaptics();
  if (!mod) return;
  void mod.impactAsync(mod.ImpactFeedbackStyle.Light).catch(() => {});
}

export function hapticMedium(): void {
  const mod = getHaptics();
  if (!mod) return;
  void mod.impactAsync(mod.ImpactFeedbackStyle.Medium).catch(() => {});
}

export function hapticSelection(): void {
  const mod = getHaptics();
  if (!mod) return;
  void mod.selectionAsync().catch(() => {});
}

export function hapticSuccess(): void {
  const mod = getHaptics();
  if (!mod) return;
  void mod.notificationAsync(mod.NotificationFeedbackType.Success).catch(() => {});
}

export function hapticWarning(): void {
  const mod = getHaptics();
  if (!mod) return;
  void mod.notificationAsync(mod.NotificationFeedbackType.Warning).catch(() => {});
}
