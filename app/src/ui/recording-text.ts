/** Textos da gravação do master (sem React Native, para os testes). */
import type { PreviewOptions, RecordingEnded, RecordingResult, TrackSource } from '../engine/types.ts';

/** `mm:ss` (ou `h:mm:ss`) do tempo gravado. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(h > 0 ? 2 : 1, '0');
  return `${h > 0 ? `${h}:` : ''}${mm}:${String(s).padStart(2, '0')}`;
}

/** Tempo por extenso para leitores de tela ("1 minuto e 5 segundos"). */
export function spokenElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const part = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const parts = [h ? part(h, 'hora', 'horas') : '', m ? part(m, 'minuto', 'minutos') : '', s || (!h && !m) ? part(s, 'segundo', 'segundos') : '']
    .filter(Boolean);
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} e ${parts.at(-1)}` : parts[0];
}

const MODE_LABELS: Record<string, string> = {
  dj: 'DJ', pads: 'Pads', instrumentos: 'Instrumentos', codigo: 'Código', estudio: 'Estúdio', master: 'Gravação',
};

/** Rótulo do modo que iniciou a gravação (`label` de `startRecording`). */
export function recordingModeLabel(label: string): string {
  return MODE_LABELS[label] ?? (label ? label[0].toUpperCase() + label.slice(1) : 'Gravação');
}

/** `sarau-<modo>-<yyyyMMdd-HHmmss>[-SSS].wav` → modo legível. */
export function recordingModeOf(name: string): string {
  const m = /^sarau-([a-z0-9-]+?)-\d{8}-\d{6}(?:-\d{3})?\.wav$/.exec(name);
  return m ? recordingModeLabel(m[1]) : 'Gravação';
}

/** Caminho absoluto sem `file://` nem escapes, para comparar o arquivo listado com o que o motor grava. */
export function recordingPathKey(pathOrUri: string): string {
  let path = pathOrUri.replace(/^file:\/\//, '');
  try { path = decodeURIComponent(path); } catch { /* já sem escapes */ }
  return path.replace(/\/{2,}/g, '/');
}

/** O arquivo `uri` é o que está sendo gravado agora? */
export function isRecordingFile(uri: string, recordingPath: string | null | undefined): boolean {
  return Boolean(recordingPath) && recordingPathKey(uri) === recordingPathKey(recordingPath ?? '');
}

/** Avisos do arquivo salvo: trechos perdidos (`overruns`) e limite do WAV. */
function warnings(result: RecordingResult): string {
  const notes: string[] = [];
  if (result.overruns > 0) notes.push('O aparelho não acompanhou a gravação em alguns momentos e trechos curtos ficaram de fora.');
  if (result.limitReached) notes.push('A gravação parou no tamanho máximo de um arquivo WAV (4 GB).');
  return notes.length ? ` ${notes.join(' ')}` : '';
}

/** Corpo do alerta "Gravação salva". */
export function recordingSavedMessage(result: RecordingResult): string {
  return `${formatElapsed(result.durationSecs * 1000)} gravados. O arquivo fica em Ajustes → Gravações.${warnings(result)}`;
}

/** Título e corpo do aviso de uma gravação que terminou sozinha. */
export function recordingEndedMessage(ended: RecordingEnded): { title: string; message: string; path: string | null } {
  const mode = recordingModeLabel(ended.label);
  if (ended.reason === 'failed') {
    return {
      title: 'A gravação falhou',
      message: `A gravação (${mode}) parou com ${formatElapsed(ended.durationSecs * 1000)}: ${ended.message} O que foi gravado até ali fica em Ajustes → Gravações.`,
      path: null,
    };
  }
  const saved = recordingSavedMessage(ended.result);
  if (ended.reason === 'background') {
    return {
      title: 'Gravação encerrada',
      message: `O Sarau saiu da tela, então a gravação (${mode}) foi finalizada para não gravar silêncio. ${saved}`,
      path: ended.result.path,
    };
  }
  if (ended.reason === 'limit') return { title: 'Gravação encerrada', message: saved, path: ended.result.path };
  return { title: 'Gravação encerrada', message: `O motor de áudio encerrou a gravação (${mode}). ${saved}`, path: ended.result.path };
}

/**
 * Origem e janela para ouvir uma gravação dentro do app (Ajustes → Gravações) pela voz de prévia
 * do motor: caminho absoluto (sem `file://`) e duração inteira, não os 12 s padrão da prévia.
 */
export function recordingPreview(uri: string, mode: string, durationMs: number | null): { source: TrackSource; options: PreviewOptions } {
  const durationSecs = durationMs !== null && Number.isFinite(durationMs) ? durationMs / 1000 : undefined;
  return {
    source: { kind: 'file', path: recordingPathKey(uri), meta: { title: `Gravação ${mode}`, durationSecs } },
    options: { startSecs: 0, maxSecs: durationSecs !== undefined ? Math.ceil(durationSecs) + 1 : 3600 },
  };
}

/** Largura (dp, já dividida pela escala da fonte) a partir da qual o botão Gravar mostra o texto. */
export const RECORD_LABEL_MIN_WIDTH = 380;

/**
 * Regra única do botão Gravar em todos os modos (achado #13): texto "Gravar" quando a janela tem
 * espaço; só o ícone em janelas estreitas ou com fonte muito grande.
 */
export function recordButtonShowsLabel(windowWidth: number, fontScale = 1): boolean {
  return windowWidth / Math.max(1, fontScale) >= RECORD_LABEL_MIN_WIDTH;
}
