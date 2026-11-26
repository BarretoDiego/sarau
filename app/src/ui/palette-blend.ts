import { contrastRatio, hexToRgb, type ArtworkPalette } from '../vendor/vitrola/artwork-palette.ts';

const toHex = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');

/** Interpolação linear entre duas cores hex (`t` = 0 → a, 1 → b). */
export function mixHex(a: string, b: string, t: number): string {
  const k = Math.max(0, Math.min(1, t));
  const ca = hexToRgb(a);
  const cb = hexToRgb(b);
  return `#${toHex(ca.r + (cb.r - ca.r) * k)}${toHex(ca.g + (cb.g - ca.g) * k)}${toHex(ca.b + (cb.b - ca.b) * k)}`;
}

/** Posição do crossfader (−1..1) → peso do deck B (0..1). */
export const crossfaderWeight = (crossfader: number) => (Math.max(-1, Math.min(1, crossfader)) + 1) / 2;

function bestContrast(background: string, candidates: string[]): string {
  return candidates.reduce((best, c) => (contrastRatio(c, background) > contrastRatio(best, background) ? c : best));
}

/**
 * Assinatura visual do modo DJ: o fundo ambiente mistura as paletas das capas dos dois decks
 * seguindo o crossfader. As cores de texto não são interpoladas (um meio-termo pode perder
 * contraste): escolhemos, entre as tintas dos dois decks e o branco/preto de reserva, a que tem
 * mais contraste sobre o topo misturado — o que mantém AA (≥ 4,5:1).
 */
export function blendPalettes(a: ArtworkPalette, b: ArtworkPalette, crossfader: number): ArtworkPalette {
  const t = crossfaderWeight(crossfader);
  const hero = [mixHex(a.hero[0], b.hero[0], t), mixHex(a.hero[1], b.hero[1], t), mixHex(a.hero[2], b.hero[2], t)] as const;
  const fallbacks = ['#FFFFFF', '#111018'];
  return {
    hero,
    accent: bestContrast(hero[0], [t < 0.5 ? a.accent : b.accent, t < 0.5 ? b.accent : a.accent, ...fallbacks]),
    accentSoft: mixHex(a.accentSoft, b.accentSoft, t),
    accentInk: t < 0.5 ? a.accentInk : b.accentInk,
    surface: mixHex(a.surface, b.surface, t),
    border: mixHex(a.border, b.border, t),
    ink: bestContrast(hero[0], [a.ink, b.ink, ...fallbacks]),
    muted: bestContrast(hero[0], [a.muted, b.muted, ...fallbacks]),
    glow: mixHex(a.glow, b.glow, t),
    hue: Math.round(a.hue + (((b.hue - a.hue + 540) % 360) - 180) * t + 360) % 360,
  };
}
