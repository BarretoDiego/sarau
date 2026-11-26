import type { ComponentProps } from 'react';
import { SymbolView } from 'expo-symbols';
import { Platform, useWindowDimensions } from 'react-native';

type PlatformSymbols = Extract<ComponentProps<typeof SymbolView>['name'], object>;

/** Ícones do Sarau (SF Symbols no iOS, Material Symbols no Android/web), no padrão do Vitrola. */
const symbols = {
  dj: ['opticaldisc', 'album'],
  pads: ['square.grid.3x3.fill', 'grid_view'],
  studio: ['slider.horizontal.3', 'tune'],
  instruments: ['guitars', 'piano'],
  code: ['chevron.left.forwardslash.chevron.right', 'code'],
  settings: ['gearshape', 'settings'],
  back: ['chevron.left', 'chevron_left'],
  close: ['xmark', 'close'],
  play: ['play.fill', 'play_arrow'],
  pause: ['pause.fill', 'pause'],
  stop: ['stop.fill', 'stop'],
  record: ['record.circle', 'fiber_manual_record'],
  sync: ['arrow.triangle.2.circlepath', 'sync'],
  loop: ['repeat', 'repeat'],
  search: ['magnifyingglass', 'search'],
  library: ['music.note.list', 'queue_music'],
  headphones: ['headphones', 'headphones'],
  lock: ['lock.fill', 'lock'],
  metronome: ['metronome', 'timer'],
  qr: ['qrcode.viewfinder', 'qr_code_scanner'],
  link: ['link', 'link'],
  server: ['externaldrive.connected.to.line.below', 'dns'],
  check: ['checkmark.circle.fill', 'check_circle'],
  warning: ['exclamationmark.triangle', 'warning'],
  chevronDown: ['chevron.down', 'expand_more'],
  chevronRight: ['chevron.right', 'chevron_right'],
  chevronUp: ['chevron.up', 'expand_less'],
  waveform: ['waveform', 'graphic_eq'],
  scissors: ['scissors', 'content_cut'],
  mixer: ['slider.vertical.3', 'equalizer'],
  tap: ['hand.tap', 'touch_app'],
  plus: ['plus', 'add'],
  sparkles: ['sparkles', 'auto_awesome'],
  ipad: ['ipad.landscape', 'tablet'],
  refresh: ['arrow.clockwise', 'refresh'],
  trash: ['trash', 'delete'],
  share: ['square.and.arrow.up', 'share'],
  /** Uma tomada gravada (Instrumentos). */
  take: ['waveform.circle', 'audio_file'],
  /** Abrir no Estúdio. */
  studioOpen: ['arrow.up.forward.app', 'open_in_new'],
} satisfies Record<string, [PlatformSymbols['ios'], PlatformSymbols['android']]>;

export type SarauIconName = keyof typeof symbols;

export function SarauIcon({ name, color, size = 20 }: { name: SarauIconName; color: string; size?: number }) {
  const [ios, android] = symbols[name];
  const { fontScale } = useWindowDimensions();
  // Material Symbols use a text glyph inside a fixed-size view on Android.
  const box = Platform.OS === 'android' && fontScale > 1 ? Math.ceil(size * fontScale) : size;
  return (
    <SymbolView name={{ ios, android, web: android }} tintColor={color} size={size} weight="semibold"
      style={box > size ? { width: box, height: box, alignItems: 'center', justifyContent: 'center' } : undefined}
      accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" />
  );
}
