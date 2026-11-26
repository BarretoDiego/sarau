import { contrastRatio } from '../../vendor/vitrola/artwork-palette.ts';

export type VelocityMode = 'position' | 'fixed';

/**
 * Velocidade MIDI (1..127) a partir da posição vertical do toque dentro do pad (pads.md §2.4, modo a):
 * embaixo = forte, em cima = fraco — como iMPC e Koala.
 *
 * - `curve` < 1 deixa o pad "mais sensível" (chega ao forte antes), > 1 exige ir mais para baixo.
 * - Uma margem de 8 % em cada borda satura em 1 e 127 para o dedo não precisar acertar o pixel.
 * - `fixed` (Full Level) devolve sempre 127.
 */
export function velocityFromTouch(locationY: number, padHeight: number, mode: VelocityMode = 'position', curve = 1): number {
  if (mode === 'fixed') return 127;
  if (!(padHeight > 0) || !Number.isFinite(locationY)) return 100;
  const margin = 0.08;
  const raw = locationY / padHeight; // 0 = topo, 1 = base
  const normalized = Math.max(0, Math.min(1, (raw - margin) / (1 - 2 * margin)));
  const shaped = Math.pow(normalized, Math.max(0.2, Math.min(5, curve)));
  return Math.max(1, Math.min(127, Math.round(1 + shaped * 126)));
}

/** Pad 0..15 → posição na grade 4×4 com o pad 1 no canto inferior esquerdo (layout MPC). */
export function padGridPosition(pad: number): { row: number; col: number } {
  const col = pad % 4;
  const rowFromBottom = Math.floor(pad / 4);
  return { row: 3 - rowFromBottom, col };
}

/** Map a finger in grid-local coordinates to its MPC pad, excluding the gutters. */
export function padAtPoint(x: number, y: number, size: number, gap: number): { pad: number; y: number } | null {
  if (!(x >= 0 && y >= 0 && x < size && y < size)) return null;
  const face = (size - gap * 3) / 4;
  const stride = face + gap;
  const row = Math.floor(y / stride);
  const col = Math.floor(x / stride);
  const localY = y - row * stride;
  if (localY >= face || x - col * stride >= face) return null;
  return { pad: (3 - row) * 4 + col, y: localY };
}

export const BANK_LABELS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'] as const;

/** Matizes dos bancos (estilo LEDs RGB da MPC). */
const BANK_HUES = [35, 8, 196, 142, 262, 318, 172, 52];

function hsl(h: number, s: number, l: number): string {
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    const c = l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(c * 255).toString(16).padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

export type BankColors = { fill: string; lit: string; ink: string; litInk: string; edge: string };

/**
 * Cores opacas do banco (pads nunca são de vidro — pads.md §3.5). As tintas do rótulo (apagado e aceso)
 * são escolhidas para manter contraste AA (≥ 4,5:1) em cada estado.
 */
export function bankColors(bank: number, scheme: 'dark' | 'light'): BankColors {
  const hue = BANK_HUES[((bank % 8) + 8) % 8];
  const fill = scheme === 'dark' ? '#25272E' : '#ECEBF0';
  const lit = scheme === 'dark' ? hsl(hue, 76, 73) : hsl(hue, 77, 70);
  const edge = scheme === 'dark' ? '#3A3D46' : '#BFC0CA';
  const best = (background: string) =>
    contrastRatio('#FFFFFF', background) >= contrastRatio('#14121F', background) ? '#FFFFFF' : '#14121F';
  return { fill, lit, ink: best(fill), litInk: best(lit), edge };
}

/** Tap tempo: média dos últimos intervalos (descarta toques com mais de 2 s de intervalo). */
export function tapTempo(tapsMs: number[]): number | null {
  const recent: number[] = [];
  for (let i = tapsMs.length - 1; i > 0 && recent.length < 6; i--) {
    const gap = tapsMs[i] - tapsMs[i - 1];
    if (gap <= 0 || gap > 2000) break;
    recent.push(gap);
  }
  if (recent.length < 1) return null;
  const avg = recent.reduce((sum, gap) => sum + gap, 0) / recent.length;
  return Math.round((60000 / avg) * 10) / 10;
}
