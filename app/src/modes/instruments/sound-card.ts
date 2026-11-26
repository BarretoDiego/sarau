/**
 * Textos de um card do seletor de Som (visível e para leitores de tela), sem React.
 * O card mostra nome amigável, família, estado e tamanho; a atribuição completa fica nos Créditos.
 */
import { FAMILY_LABELS, formatBytes, instrumentDisplayName, type SoundOption } from './sound-catalog.ts';
import type { DownloadPlan, ItemStatus } from './sound-controller.ts';

export type SoundCardText = {
  title: string;
  family: string;
  /** Linha pequena: tamanho no aparelho e licença (Acervo) ou a descrição (sintetizado). */
  details: string;
  status: string;
  tone: 'accent' | 'muted' | 'danger';
  accessibilityLabel: string;
};

export function soundCardText(option: SoundOption, { selected, status, plan }: {
  selected: boolean; status?: ItemStatus; plan?: DownloadPlan;
}): SoundCardText {
  if (option.kind === 'synth') {
    const state = selected ? 'Em uso' : 'Pronto, sem download';
    return {
      title: option.name, family: option.family, details: option.description, status: state,
      tone: selected ? 'accent' : 'muted',
      accessibilityLabel: `${option.name}, ${option.family}, sintetizado. ${state}.`,
    };
  }
  const { instrument } = option;
  const title = instrumentDisplayName(instrument);
  const family = FAMILY_LABELS[instrument.family] ?? FAMILY_LABELS.other;
  const ready = status?.state === 'ready' || (plan !== undefined && plan.missingBytes === 0 && status?.state !== 'downloading');
  const onDevice = plan && plan.bytes > 0 ? formatBytes(plan.bytes) : formatBytes(instrument.totalBytes);
  const toDownload = plan ? formatBytes(plan.missingBytes) : instrument.totalBytes > 0 ? `até ${formatBytes(instrument.totalBytes)}` : '';
  const percent = Math.round((status?.fraction ?? 0) * 100);

  let state: string;
  let spokenState: string;
  let tone: SoundCardText['tone'] = 'muted';
  if (selected) { state = 'Em uso'; spokenState = 'em uso'; tone = 'accent'; }
  else if (status?.state === 'downloading') { state = `Baixando ${percent}%`; spokenState = `baixando, ${percent}%`; }
  else if (status?.state === 'error') { state = 'Erro · tentar de novo'; spokenState = 'o download falhou, toque para tentar de novo'; tone = 'danger'; }
  else if (ready) { state = 'Pronto no aparelho'; spokenState = 'pronto no aparelho'; }
  else { state = toDownload ? `Baixar · ${toDownload}` : 'Baixar'; spokenState = 'não baixado'; }

  const size = ready || selected ? (onDevice ? `${onDevice} no aparelho` : '') : toDownload ? `${toDownload} para baixar` : '';
  const license = instrument.license.trim();
  return {
    title, family, status: state, tone,
    details: [ready || selected ? size : '', license].filter(Boolean).join(' · '),
    accessibilityLabel: `${[title, family, size, spokenState].filter(Boolean).join(', ')}.${license ? ` Licença ${license}.` : ''}`,
  };
}
