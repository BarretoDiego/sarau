// Sarau addition (not in the Vitrola original).
/**
 * Sarau change (#31, emenda do fundo da Home): o iOS interpola o gradiente no quadrado unitário,
 * mas o Android usa pixels. Numa caixa mais larga que alta, a diagonal (1,0)→(0,1) em pixels deixa o
 * canto inferior direito ainda colorido (t≈0,29 < 0,5) e a borda da caixa aparece como emenda.
 * No Android o fim é escolhido para que as isolinhas sejam as mesmas do iOS: a borda de baixo
 * chega a t ≥ 0,5 e fica transparente.
 */
export function diagonalEnd(width: number, height: number, android: boolean): { x: number; y: number } {
  if (!android || !(width > 0) || !(height > 0)) return { x: 0, y: 1 };
  const k = (2 * width * height) / (width * width + height * height);
  return { x: 1 - (k * height) / width, y: (k * width) / height };
}

