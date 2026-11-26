// Vendored from apps/discoteca/expo-client/src/ui/primitives.tsx — keep in sync until extracted to a shared package
// Sarau adapts the shared primitives to darker, less saturated work surfaces.
import { memo, type ComponentProps, type ReactNode } from 'react';
import { Image } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import { SymbolView } from 'expo-symbols';
import { Pressable, StyleSheet, Text, View, useColorScheme } from 'react-native';

const dark = {
  background: '#10121A',
  surface: '#191D28',
  elevated: '#262C3B',
  border: '#3F485B',
  ink: '#F3F4F9',
  muted: '#B4BDCE',
  accent: '#C3ABFF',
  accentSoft: '#3E385E',
  accentInk: '#251737',
  coral: '#FF9D93',
  coralInk: '#321723',
  danger: '#FFABA4',
  online: '#83DEB6',
  feature: '#242038',
  hero: ['#292A50', '#302745', '#1D1D35'],
  nav: ['#423961', '#343F67'],
  tones: [['#41325E', '#D1B7FF'], ['#503241', '#FFB5B8'], ['#293F63', '#B1CFFF']],
} as const;
const light = {
  background: '#ECEBF6',
  surface: '#F8F7FD',
  elevated: '#E8E6F4',
  border: '#D8D5E8',
  ink: '#1B1A39',
  muted: '#565470',
  accent: '#6447A7',
  accentSoft: '#ECE3FB',
  accentInk: '#FFFFFF',
  coral: '#FF9188',
  coralInk: '#361923',
  danger: '#9F302D',
  online: '#247956',
  feature: '#F2EDF9',
  hero: ['#E4DFF7', '#F6E4EF', '#ECEBF6'],
  nav: ['#F2E8FF', '#CED3F9'],
  tones: [['#EADFFE', '#6447A7'], ['#FFE6E9', '#983645'], ['#DFECFF', '#3F65A4']],
} as const;

export type Palette = typeof dark | typeof light;

export function usePalette() {
  return useColorScheme() === 'light' ? light : dark;
}

export function BrandMark() {
  const theme = usePalette();
  return (
    <View style={common.mark} accessible={false} importantForAccessibility="no-hide-descendants">
      {[9, 17, 24, 17, 9].map((height, index) => (
        <View key={index} style={{width: 3, height, borderRadius: 2, backgroundColor: theme.accent, opacity: [0.58, 0.82, 1, 0.82, 0.58][index]}} />
      ))}
    </View>
  );
}


type PlatformSymbols = Extract<ComponentProps<typeof SymbolView>['name'], object>;

const symbols = {
  home: ['house.fill', 'home'],
  search: ['magnifyingglass', 'search'],
  library: ['books.vertical.fill', 'library_music'],
  download: ['arrow.down.circle', 'file_download'],
  settings: ['gearshape', 'settings'],
  music: ['music.note', 'music_note'],
  album: ['record.circle', 'album'],
  artist: ['person.2.fill', 'groups'],
  playlist: ['music.note.list', 'queue_music'],
  radio: ['dot.radiowaves.left.and.right', 'radio'],
  podcast: ['mic.fill', 'mic'],
  play: ['play.fill', 'play_arrow'],
  pause: ['pause.fill', 'pause'],
  backward: ['backward.end.fill', 'skip_previous'],
  forward: ['forward.end.fill', 'skip_next'],
  replay: ['gobackward.5', 'replay_5'],
  advance: ['goforward.5', 'forward_5'],
  expand: ['chevron.up', 'expand_less'],
  collapse: ['chevron.down', 'expand_more'],
  back: ['chevron.left', 'chevron_left'],
  more: ['chevron.right', 'chevron_right'],
  dots: ['ellipsis', 'more_horiz'],
  queueAdd: ['text.badge.plus', 'playlist_add'],
  playNext: ['text.insert', 'queue_music'],
  downloaded: ['arrow.down.circle.fill', 'download_done'],
  sound: ['waveform', 'graphic_eq'],
  up: ['arrow.up', 'arrow_upward'],
  down: ['arrow.down', 'arrow_downward'],
  close: ['xmark', 'close'],
  lyrics: ['quote.bubble', 'lyrics'],
  shuffle: ['shuffle', 'shuffle'],
  repeat: ['repeat', 'repeat'],
  repeatOne: ['repeat.1', 'repeat_one'],
  refresh: ['arrow.clockwise', 'refresh'],
  check: ['checkmark.circle.fill', 'check_circle'],
  cloud: ['externaldrive.connected.to.line.below', 'dns'],
  cloudDownload: ['icloud.and.arrow.down', 'cloud_download'],
  offline: ['wifi.slash', 'wifi_off'],
  plus: ['plus', 'add'],
  trash: ['trash', 'delete'],
  stop: ['xmark.circle', 'cancel'],
  speaker: ['speaker.wave.2', 'volume_up'],
  warning: ['exclamationmark.circle', 'error'],
  info: ['info.circle', 'info'],
  heart: ['heart', 'favorite_border'],
  heartFill: ['heart.fill', 'favorite'],
  star: ['star', 'star_border'],
  starFill: ['star.fill', 'star'],
  thumbsDown: ['hand.thumbsdown', 'thumb_down'],
  sparkles: ['sparkles', 'auto_awesome'],
  sort: ['arrow.up.arrow.down', 'sort'],
  clear: ['xmark.bin', 'clear_all'],
  infinity: ['infinity', 'all_inclusive'],
  moon: ['moon.stars', 'bedtime'],
  speed: ['gauge.with.needle', 'speed'],
  vinyl: ['opticaldisc', 'album'],
  pin: ['pin', 'push_pin'],
  pinFill: ['pin.fill', 'push_pin'],
  share: ['square.and.arrow.up', 'share'],
  translate: ['globe', 'translate'],
  history: ['clock.arrow.circlepath', 'history'],
  edit: ['pencil', 'edit'],
  filter: ['line.3.horizontal.decrease.circle', 'filter_list'],
  // Sarau: "Ler QR Code" em Conexões.
  qr: ['qrcode.viewfinder', 'qr_code_scanner'],
} satisfies Record<string, [PlatformSymbols['ios'], PlatformSymbols['android']]>;

export type IconName = keyof typeof symbols;

export function Icon({ name, color, size = 21 }: {name: IconName; color: string; size?: number}) {
  const [sf, material] = symbols[name];
  return <SymbolView name={{ios: sf, android: material, web: material}} tintColor={color} size={size} weight="semibold"
    accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants" />;
}

export function IconButton({ name, label, onPress, active, disabled, prominent, warm, size = 44, color }: {
  name: IconName;
  label: string;
  onPress: () => void;
  active?: boolean;
  disabled?: boolean;
  prominent?: boolean;
  warm?: boolean;
  size?: number;
  color?: string;
}) {
  const theme = usePalette();
  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{ disabled, selected: active }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        width: size, height: size, borderRadius: size / 2, borderCurve: 'continuous',
        alignItems: 'center', justifyContent: 'center',
        backgroundColor: warm ? theme.coral : prominent ? theme.accent : active ? theme.accentSoft : 'transparent',
        opacity: disabled ? 0.38 : pressed ? 0.65 : 1,
      })}
    >
      <Icon name={name} size={size > 54 ? 30 : 21} color={color ?? (warm ? theme.coralInk : prominent ? theme.accentInk : active ? theme.accent : theme.ink)} />
    </Pressable>
  );
}

export function Action({ label, onPress, icon, disabled, secondary, warm }: {
  label: string; onPress: () => void; icon?: IconName; disabled?: boolean; secondary?: boolean; warm?: boolean;
}) {
  const theme = usePalette();
  const tint = warm ? theme.coralInk : secondary ? theme.ink : theme.accentInk;
  return (
    <Pressable
      accessibilityRole="button" accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
      style={({pressed}) => [
        common.action,
        {backgroundColor: warm ? theme.coral : secondary ? theme.elevated : theme.accent, opacity: disabled ? 0.45 : pressed ? 0.72 : 1},
      ]}
    >
      {icon && <Icon name={icon} size={18} color={tint} />}
      <Text style={{color: tint, fontWeight: '700', fontSize: 14, flexShrink: 1}}>{label}</Text>
    </Pressable>
  );
}

/**
 * Server cover URLs carry a per-session token/salt, so the raw URL changes on every launch.
 * Keying the disk cache by cover id and size keeps covers instant after the first load.
 */
export function coverCacheKey(uri: string | undefined) {
  if (!uri || !uri.includes('/getCoverArt')) return undefined;
  try {
    const url = new URL(uri);
    const id = url.searchParams.get('id');
    return id ? `cover|${url.origin}|${id}|${url.searchParams.get('size') ?? ''}` : undefined;
  } catch {
    return undefined;
  }
}

export const Artwork = memo(function Artwork({ uri, headers, size, icon = 'music', round = false, seed = '', placeholderUri }: {
  uri?: string; headers?: Record<string, string>; size: number; icon?: IconName; round?: boolean; seed?: string;
  /** Smaller cover already in the cache, shown while the full-size one loads. */
  placeholderUri?: string;
}) {
  const colors = [
    ['#BD83C8', '#594583'],
    ['#D18B79', '#79446B'],
    ['#6F78B0', '#443762'],
    ['#618A83', '#4A4A76'],
  ] as const;
  const shades = colors[(seed.codePointAt(0) ?? 0) % colors.length];
  return (
    <View style={{
      width: size, height: size, borderRadius: round ? size / 2 : Math.min(size * 0.19, 22),
      borderCurve: 'continuous', overflow: 'hidden', flexShrink: 0,
    }}>
      <LinearGradient colors={shades} style={[StyleSheet.absoluteFill, {alignItems: 'center', justifyContent: 'center'}]}>
        <Icon name={icon} color="#FFF5FD" size={Math.min(Math.ceil(size * 0.4), 48)} />
      </LinearGradient>
      {uri ? <Image source={{uri, headers, cacheKey: coverCacheKey(uri)}} style={StyleSheet.absoluteFill} contentFit="cover"
        cachePolicy="disk" recyclingKey={coverCacheKey(uri) ?? uri} transition={140} accessible={false}
        placeholder={placeholderUri ? {uri: placeholderUri, cacheKey: coverCacheKey(placeholderUri)} : undefined} placeholderContentFit="cover" /> : null}
    </View>
  );
});

export function Panel({ children }: { children: ReactNode }) {
  const theme = usePalette();
  return <View style={[common.panel, {backgroundColor: theme.surface, borderColor: theme.border}]}>{children}</View>;
}

export const common = StyleSheet.create({
  mark: {width: 29, height: 28, justifyContent: 'center', alignItems: 'center', flexDirection: 'row', gap: 3},
  horizon: {left: '34%', right: 0, top: 0, bottom: 0},
  action: {
    minHeight: 46, borderRadius: 17, borderCurve: 'continuous', gap: 8,
    paddingHorizontal: 15, paddingVertical: 10, justifyContent: 'center', alignItems: 'center', flexDirection: 'row',
  },
  panel: {borderWidth: StyleSheet.hairlineWidth, borderRadius: 22, borderCurve: 'continuous', padding: 16, gap: 12},
  body: {fontSize: 14, lineHeight: 21},
  row: {flexDirection: 'row', alignItems: 'center', gap: 12},
  title: {fontSize: 32, letterSpacing: -1.1, fontWeight: '800'},
  heading: {fontSize: 20, letterSpacing: -0.35, fontWeight: '800'},
});

export function formatTime(seconds: number | undefined) {
  const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds ?? 0 : 0));
  const minutes = Math.floor(total / 60);
  const remainder = (total % 60).toString().padStart(2, '0');
  if (minutes < 60) return `${minutes}:${remainder}`;
  return `${Math.floor(minutes / 60)}:${(minutes % 60).toString().padStart(2, '0')}:${remainder}`;
}
