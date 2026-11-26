// Vendored from apps/discoteca/expo-client/src/ui/glass.tsx — keep in sync until extracted to a shared package
import { useEffect, useState, type ReactNode } from 'react';
import {
  AccessibilityInfo,
  Platform,
  StyleSheet,
  View,
  useColorScheme,
  type StyleProp,
  type ViewProps,
  type ViewStyle,
} from 'react-native';
import { usePalette } from './primitives';

type GlassEffectModule = typeof import('expo-glass-effect');
type BlurModule = typeof import('expo-blur');

let glassMod: GlassEffectModule | null | undefined;
let blurMod: BlurModule | null | undefined;

function getGlassEffect(): GlassEffectModule | null {
  if (Platform.OS !== 'ios') return null;
  if (glassMod !== undefined) return glassMod;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    glassMod = require('expo-glass-effect') as GlassEffectModule;
  } catch {
    glassMod = null;
  }
  return glassMod;
}

function getBlur(): BlurModule | null {
  if (Platform.OS === 'web') return null;
  if (blurMod !== undefined) return blurMod;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    blurMod = require('expo-blur') as BlurModule;
  } catch {
    blurMod = null;
  }
  return blurMod;
}

function canUseLiquidGlass(): boolean {
  const mod = getGlassEffect();
  if (!mod || typeof mod.isLiquidGlassAvailable !== 'function') return false;
  try {
    return Boolean(mod.isLiquidGlassAvailable());
  } catch {
    return false;
  }
}

export function useReduceTransparency(): boolean {
  const [reduce, setReduce] = useState(false);

  useEffect(() => {
    let mounted = true;
    const info = AccessibilityInfo as typeof AccessibilityInfo & {
      isReduceTransparencyEnabled?: () => Promise<boolean>;
    };
    if (typeof info.isReduceTransparencyEnabled === 'function') {
      void info.isReduceTransparencyEnabled().then((value) => {
        if (mounted) setReduce(Boolean(value));
      }).catch(() => {});
    }
    let subscription: { remove(): void } | undefined;
    try {
      const addListener = AccessibilityInfo.addEventListener as (
        eventName: string,
        handler: (value: boolean) => void,
      ) => { remove(): void };
      subscription = addListener('reduceTransparencyChanged', (value) => {
        if (mounted) setReduce(Boolean(value));
      });
    } catch {
      // Older Android/web environments may not support reduceTransparencyChanged.
    }
    return () => {
      mounted = false;
      subscription?.remove();
    };
  }, []);

  return reduce;
}

export type GlassSurfaceProps = ViewProps & {
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
  tintColor?: string;
  borderColor?: string;
  intensity?: number;
  interactive?: boolean;
  /** Opaque override color when ReduceTransparency is enabled. */
  opaqueColor?: string;
};

/**
 * Adaptive "Vidro Acústico" surface:
 * 1. ReduceTransparency enabled -> opaque high-contrast surface
 * 2. iOS 26+ with expo-glass-effect -> native GlassView
 * 3. iOS < 26 with expo-blur -> native BlurView + translucent overlay
 * 4. Android / Web / fallback -> tinted translucent surface with subtle specular border
 */
export function GlassSurface({
  children,
  style,
  tintColor,
  borderColor,
  intensity = 55,
  interactive = false,
  opaqueColor,
  ...rest
}: GlassSurfaceProps) {
  const theme = usePalette();
  const scheme = useColorScheme() === 'light' ? 'light' : 'dark';
  const reduceTransparency = useReduceTransparency();

  const specularBorder = borderColor ?? (scheme === 'light' ? 'rgba(27,26,57,0.12)' : 'rgba(255,255,255,0.16)');

  if (reduceTransparency) {
    return (
      <View
        {...rest}
        style={[
          styles.base,
          {
            backgroundColor: opaqueColor ?? theme.surface,
            borderColor: theme.border,
            borderWidth: 1,
          },
          style,
        ]}
      >
        {children}
      </View>
    );
  }

  if (canUseLiquidGlass()) {
    const mod = getGlassEffect();
    if (mod?.GlassView) {
      const NativeGlassView = mod.GlassView;
      return (
        <NativeGlassView
          {...rest}
          glassEffectStyle="regular"
          tintColor={tintColor}
          isInteractive={interactive}
          colorScheme={scheme}
          style={[
            styles.base,
            {
              borderColor: specularBorder,
              borderWidth: StyleSheet.hairlineWidth,
            },
            style,
          ]}
        >
          {children}
        </NativeGlassView>
      );
    }
  }

  if (Platform.OS === 'ios') {
    const mod = getBlur();
    if (mod?.BlurView) {
      const NativeBlurView = mod.BlurView;
      const overlay = tintColor ?? (scheme === 'light' ? 'rgba(248,247,253,0.68)' : 'rgba(24,25,44,0.58)');
      return (
        <View
          {...rest}
          style={[
            styles.base,
            {
              borderColor: specularBorder,
              borderWidth: StyleSheet.hairlineWidth,
            },
            style,
          ]}
        >
          <NativeBlurView
            tint={scheme === 'light' ? 'systemChromeMaterialLight' : 'systemChromeMaterialDark'}
            intensity={intensity}
            style={StyleSheet.absoluteFill}
            pointerEvents="none"
          />
          <View style={[StyleSheet.absoluteFill, { backgroundColor: overlay }]} pointerEvents="none" />
          {children}
        </View>
      );
    }
  }

  const fallbackBg = tintColor ?? (scheme === 'light' ? 'rgba(248,247,253,0.92)' : 'rgba(30,31,54,0.88)');
  return (
    <View
      {...rest}
      style={[
        styles.base,
        {
          backgroundColor: fallbackBg,
          borderColor: specularBorder,
          borderWidth: StyleSheet.hairlineWidth,
        },
        style,
      ]}
    >
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  base: {
    overflow: 'hidden',
    borderCurve: 'continuous',
  },
});
