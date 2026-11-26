// Vendored from apps/discoteca/expo-client/src/ui/artwork-palette.ts — keep in sync until extracted to a shared package
export type ArtworkPalette = {
  hero: readonly [string, string, string];
  accent: string;
  accentSoft: string;
  accentInk: string;
  surface: string;
  border: string;
  ink: string;
  muted: string;
  glow: string;
  hue: number;
};

type Rgb = { r: number; g: number; b: number };

function hashString(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function hslToRgb(h: number, s: number, l: number): Rgb {
  const hue = ((h % 360) + 360) % 360;
  const sat = clamp(s, 0, 100) / 100;
  const light = clamp(l, 0, 100) / 100;
  const c = (1 - Math.abs(2 * light - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = light - c / 2;

  let r = 0;
  let g = 0;
  let b = 0;
  if (hue < 60) [r, g, b] = [c, x, 0];
  else if (hue < 120) [r, g, b] = [x, c, 0];
  else if (hue < 180) [r, g, b] = [0, c, x];
  else if (hue < 240) [r, g, b] = [0, x, c];
  else if (hue < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];

  return {
    r: Math.round((r + m) * 255),
    g: Math.round((g + m) * 255),
    b: Math.round((b + m) * 255),
  };
}

function rgbToHex({ r, g, b }: Rgb): string {
  const part = (n: number) => clamp(Math.round(n), 0, 255).toString(16).padStart(2, '0');
  return `#${part(r)}${part(g)}${part(b)}`;
}

export function hexToRgb(hex: string): Rgb {
  const clean = hex.replace(/^#/, '');
  const full = clean.length === 3
    ? clean.split('').map((c) => c + c).join('')
    : clean.slice(0, 6);
  const num = Number.parseInt(full, 16);
  return {
    r: (num >> 16) & 255,
    g: (num >> 8) & 255,
    b: num & 255,
  };
}

function channelLuminance(c: number): number {
  const srgb = c / 255;
  return srgb <= 0.03928 ? srgb / 12.92 : Math.pow((srgb + 0.055) / 1.055, 2.4);
}

export function relativeLuminance(hex: string): number {
  const { r, g, b } = hexToRgb(hex);
  return 0.2126 * channelLuminance(r) + 0.7152 * channelLuminance(g) + 0.0722 * channelLuminance(b);
}

export function contrastRatio(foregroundHex: string, backgroundHex: string): number {
  const l1 = relativeLuminance(foregroundHex);
  const l2 = relativeLuminance(backgroundHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function ensureContrast(
  hue: number,
  saturation: number,
  initialLightness: number,
  backgroundHex: string,
  targetRatio: number,
  direction: 'lighter' | 'darker',
): string {
  let lightness = initialLightness;
  for (let step = 0; step < 30; step++) {
    const candidate = rgbToHex(hslToRgb(hue, saturation, lightness));
    if (contrastRatio(candidate, backgroundHex) >= targetRatio) return candidate;
    lightness = direction === 'lighter' ? Math.min(96, lightness + 2.5) : Math.max(8, lightness - 2.5);
  }
  return direction === 'lighter' ? '#F6F3FF' : '#18162B';
}

export function deriveArtworkPalette(
  seedInput: { coverArt?: string; albumId?: string; album?: string; artist?: string; title?: string } | null | undefined,
  scheme: 'dark' | 'light' = 'dark',
): ArtworkPalette {
  const seed = [
    seedInput?.coverArt,
    seedInput?.albumId,
    seedInput?.album,
    seedInput?.artist,
    seedInput?.title,
  ].filter(Boolean).join('|');

  if (!seed) {
    return scheme === 'light'
      ? {
          hero: ['#E4DFF7', '#F6E4EF', '#ECEBF6'],
          accent: '#6447A7',
          accentSoft: '#ECE3FB',
          accentInk: '#FFFFFF',
          surface: '#F8F7FD',
          border: '#D8D5E8',
          ink: '#1B1A39',
          muted: '#524F6D',
          glow: '#8867CF',
          hue: 258,
        }
      : {
          hero: ['#292A50', '#302745', '#1D1D35'],
          accent: '#C3ABFF',
          accentSoft: '#3E385E',
          accentInk: '#251737',
          surface: '#252641',
          border: '#494A69',
          ink: '#F6F3FF',
          muted: '#C8C3E0',
          glow: '#9A7CF0',
          hue: 258,
        };
  }

  const hash = hashString(seed);
  const hue = hash % 360;
  const companionHue = (hue + 28 + ((hash >>> 9) % 34)) % 360;
  const deepHue = (hue + 340) % 360;

  if (scheme === 'light') {
    const heroTop = rgbToHex(hslToRgb(hue, 44, 88));
    const heroMid = rgbToHex(hslToRgb(companionHue, 38, 91));
    const heroBottom = rgbToHex(hslToRgb(deepHue, 24, 94));
    const ink = ensureContrast(deepHue, 36, 16, heroTop, 7.0, 'darker');
    const muted = ensureContrast(deepHue, 20, 34, heroTop, 4.6, 'darker');
    const accent = ensureContrast(hue, 52, 42, heroTop, 4.6, 'darker');
    const accentSoft = rgbToHex(hslToRgb(hue, 48, 92));
    const accentInk = contrastRatio('#FFFFFF', accent) >= 4.5 ? '#FFFFFF' : '#18162B';
    const surface = rgbToHex(hslToRgb(deepHue, 24, 97));
    const border = rgbToHex(hslToRgb(hue, 22, 82));
    const glow = rgbToHex(hslToRgb(hue, 60, 62));

    return {
      hero: [heroTop, heroMid, heroBottom],
      accent,
      accentSoft,
      accentInk,
      surface,
      border,
      ink,
      muted,
      glow,
      hue,
    };
  }

  const heroTop = rgbToHex(hslToRgb(hue, 42, 22));
  const heroMid = rgbToHex(hslToRgb(companionHue, 34, 17));
  const heroBottom = rgbToHex(hslToRgb(deepHue, 32, 11));
  const ink = ensureContrast(hue, 32, 96, heroTop, 7.0, 'lighter');
  const muted = ensureContrast(hue, 26, 78, heroTop, 4.6, 'lighter');
  const accent = ensureContrast(hue, 72, 78, heroTop, 4.6, 'lighter');
  const accentSoft = rgbToHex(hslToRgb(hue, 34, 29));
  const accentInk = contrastRatio('#1B142C', accent) >= 4.5 ? '#1B142C' : '#FFFFFF';
  const surface = rgbToHex(hslToRgb(deepHue, 30, 18));
  const border = rgbToHex(hslToRgb(hue, 24, 34));
  const glow = rgbToHex(hslToRgb(hue, 68, 56));

  return {
    hero: [heroTop, heroMid, heroBottom],
    accent,
    accentSoft,
    accentInk,
    surface,
    border,
    ink,
    muted,
    glow,
    hue,
  };
}
