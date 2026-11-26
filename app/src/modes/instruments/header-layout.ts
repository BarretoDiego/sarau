/**
 * Cabeçalho dos Instrumentos: a forma depende só da largura e da escala da fonte, nunca do
 * estado (gravando, com tomada, tocando). Andamento ("92 BPM"), Gravar e Tomada estão sempre lá.
 */

/** Largura aproximada de um `ControlButton` (texto 12 pt em negrito ≈ 7,2 pt por caractere). */
function buttonWidth(chars: number, icon: boolean, fontScale: number) {
  return Math.max(44, 20 + (icon ? 24 : 0) + chars * 7.2 * fontScale);
}

export type InstrumentHeaderLayout = {
  /** Ações numa segunda linha, abaixo do título. */
  stacked: boolean;
  /** "Gravar"/"Finalizar" com texto; sem espaço, só o ícone (o rótulo de acessibilidade continua). */
  recordText: boolean;
};

/**
 * `width` é a largura útil da janela (sem as áreas seguras). `horizontal` é a barra de paisagem,
 * que também leva as abas Teclas/Cordas/Bateria.
 */
export function instrumentHeaderLayout({ width, fontScale, horizontal }: {
  width: number; fontScale: number; horizontal: boolean;
}): InstrumentHeaderLayout {
  const scale = Math.max(1, fontScale);
  const tempo = buttonWidth(9, true, scale); // "120,5 BPM"
  const record = buttonWidth(9, true, scale); // "Finalizar"
  const take = buttonWidth(6, false, scale); // "Tomada"
  const actionsWithText = tempo + record + take + 10;
  if (horizontal) {
    const tabs = 3 * (16 + 7 * 7.6 * scale) + 12;
    const room = width - 24 - 12 - 44 - 16 - tabs;
    return { stacked: false, recordText: room >= actionsWithText };
  }
  const bar = width - 16 - 20;
  const title = 52 + 12 * 9.5 * scale + 8;
  if (bar >= title + actionsWithText) return { stacked: false, recordText: true };
  return { stacked: true, recordText: bar >= actionsWithText };
}
