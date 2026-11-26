import { Directory, File, Paths, UploadType } from 'expo-file-system';
import { buildImportRequest, importOutcome, isAudioFile, localTrack, safeFileName, type ImportForm } from './browser-model';
import type { LibraryTrack } from './types';

/**
 * Fonte "Neste aparelho": o arquivo escolhido no seletor do sistema é copiado para a pasta do app
 * (`Documents/sarau-neste-aparelho`), então continua disponível depois e o motor recebe um `file://`.
 */
const folder = () => new Directory(Paths.document, 'sarau-neste-aparelho');

function ensureFolder() {
  const dir = folder();
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  return dir;
}

export function listDeviceTracks(): LibraryTrack[] {
  try {
    const dir = folder();
    if (!dir.exists) return [];
    return dir.list()
      .filter((entry): entry is File => entry instanceof File && isAudioFile(entry.name, entry.type))
      .sort((a, b) => (b.lastModified ?? 0) - (a.lastModified ?? 0))
      .map(file => localTrack({ uri: file.uri, name: file.name, size: file.size, mimeType: file.type }));
  } catch {
    return [];
  }
}

export type PickOutcome = { canceled: true } | { canceled: false; added: LibraryTrack[]; rejected: string[] };

/** Abre o seletor de arquivos do sistema (áudio) e guarda cópias locais. */
export async function pickDeviceAudio(): Promise<PickOutcome> {
  const picked = await File.pickFileAsync({ multipleFiles: true, mimeTypes: ['audio/*'] });
  if (picked.canceled) return { canceled: true };
  const dir = ensureFolder();
  const added: LibraryTrack[] = [];
  const rejected: string[] = [];
  for (const source of picked.result) {
    const name = safeFileName(source.name);
    if (!isAudioFile(name, source.type)) {
      rejected.push(source.name);
      continue;
    }
    let target = new File(dir, name);
    for (let n = 2; target.exists; n++) target = new File(dir, name.replace(/(\.[a-z0-9]+)?$/i, ` (${n})$1`));
    await source.copy(target);
    added.push(localTrack({ uri: target.uri, name: target.name, size: target.size, mimeType: source.type || target.type }));
  }
  return { canceled: false, added, rejected };
}

export function removeDeviceTrack(track: LibraryTrack) {
  if (track.source !== 'device' || !track.localUri) return;
  const file = new File(track.localUri);
  if (file.exists) file.delete();
}

/** "Enviar ao Acervo": `POST /v1/imports` multipart com o arquivo local. */
export async function sendToAcervo(connection: { baseUrl: string; token: string }, track: LibraryTrack, form: ImportForm,
  onProgress?: (fraction: number) => void, signal?: AbortSignal) {
  if (!track.localUri) throw new Error('Este som não é um arquivo deste aparelho.');
  const file = new File(track.localUri);
  const request = buildImportRequest(connection, { name: file.name, mimeType: track.mimeType ?? file.type }, form);
  const result = await file.upload(request.url, {
    httpMethod: 'POST', uploadType: UploadType.MULTIPART, fieldName: request.fieldName, mimeType: request.mimeType,
    headers: request.headers, parameters: request.parameters, signal,
    onProgress: onProgress ? progress => {
      if (progress.totalBytes > 0) onProgress(Math.min(1, progress.bytesSent / progress.totalBytes));
    } : undefined,
  });
  return importOutcome(result.status, result.body);
}
