/**
 * Altura da folha da biblioteca, igual em DJ, Pads, Estúdio e Instrumentos (sem React Native,
 * para os testes). Em retrato abre na metade e arrasta para a tela cheia; em paisagem, ou com
 * fonte grande, já abre cheia (na metade caberiam duas linhas).
 */
export type SheetDetents = {
  /** Altura em pt da posição "metade". */
  half: number;
  /** Altura em pt da posição "cheia" (até logo abaixo da barra de status). */
  full: number;
  start: 'half' | 'full';
};

/** Proporção da tela na posição "metade" em retrato. */
export const LIBRARY_HALF_RATIO = 0.62;
/** A partir desta escala de fonte, a folha abre cheia. */
export const LARGE_FONT_SCALE = 1.3;

export function librarySheetDetents(input: { width: number; height: number; fontScale?: number; topInset?: number }): SheetDetents {
  const full = Math.round(input.height - Math.max(input.topInset ?? 0, 12) - 8);
  const landscape = input.width > input.height;
  const half = landscape ? full : Math.min(full, Math.round(input.height * LIBRARY_HALF_RATIO));
  const large = (input.fontScale ?? 1) >= LARGE_FONT_SCALE;
  return { half, full, start: landscape || large ? 'full' : 'half' };
}

/** Velocidade (pt/s) a partir da qual um arraste conta como "jogar" para cima ou para baixo. */
const FLING = 900;

/**
 * Para onde a folha vai ao soltar o arraste: `close`, `half` ou `full`, pela posição final e pela
 * velocidade (positiva = para baixo).
 */
export function settleDetent(detents: SheetDetents, height: number, velocityY: number): 'close' | 'half' | 'full' {
  const { half, full } = detents;
  if (velocityY > FLING) return height < half - 8 || half >= full ? 'close' : 'half';
  if (velocityY < -FLING) return 'full';
  if (height < half * 0.6) return 'close';
  if (half >= full) return 'full';
  return height > (half + full) / 2 ? 'full' : 'half';
}
