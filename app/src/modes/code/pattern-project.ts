import { childPatterns, type Pattern } from '../../code/ast.ts';
import { formatCode, inlineCode } from '../../code/format.ts';
import { tokenize } from '../../code/sandbox.ts';

export const DEFAULT_CODE_CPS = 0.5;

export const DETACHED_PREFIX = '// nó desconectado: ';

export type SourceOptions = {
  /** Código anterior: comentários e a linha de andamento são reaproveitados onde der. */
  previous?: string;
  /** Sub-grafos soltos (não chegam à saída): viram comentários em vez de sumir. */
  detached?: Pattern[];
};

/**
 * Código editável a partir do grafo (achado #18): impressão em várias linhas, comentários do
 * código anterior religados à mesma linha quando ela continua igual (os demais vão para o topo),
 * a linha `setbpm`/`setcps` anterior mantida e nós desconectados como `// nó desconectado: …`.
 */
export function sourceForGraph(pattern: Pattern, explicitCps?: number, options: SourceOptions = {}): string {
  const body = formatCode(pattern).split('\n');
  const notes = options.previous ? previousNotes(options.previous) : { leading: [], anchored: [], loose: [], tempo: null };
  const placed = new Set<number>();
  const before = new Map<number, string[]>();
  const after = new Map<number, string>();
  const loose = [...notes.loose];
  for (const note of notes.anchored) {
    const index = body.findIndex((line, i) => !placed.has(i) && anchor(line) === note.anchor && !(note.trailing && after.has(i)));
    if (index < 0) { loose.push(note.text); continue; }
    if (note.trailing) { after.set(index, note.text); placed.add(index); } else {
      const indent = body[index].match(/^\s*/)?.[0] ?? '';
      before.set(index, [...(before.get(index) ?? []), indent + note.text]);
    }
  }
  const lines: string[] = [...notes.leading];
  if (explicitCps !== undefined) lines.push(notes.tempo && tempoOf(notes.tempo) === explicitCps ? notes.tempo : `setcps(${explicitCps})`);
  lines.push(...loose);
  body.forEach((line, i) => {
    lines.push(...(before.get(i) ?? []));
    lines.push(after.has(i) ? `${line} ${after.get(i)}` : line);
  });
  for (const p of options.detached ?? []) lines.push(DETACHED_PREFIX + inlineCode(p));
  return lines.join('\n');
}

const TEMPO_LINE = /^\s*set(bpm|cps)\s*\(\s*([0-9.]+)\s*\)\s*;?\s*$/;

/** O motor assume ciclo = 4 tempos: cps = BPM / 240 (como `setbpm`). */
export const cpsForBpm = (bpm: number) => bpm / 240;
export const bpmForCps = (cps: number) => cps * 240;

/**
 * Andamento compartilhado entre os modos: troca o número da linha `setbpm(…)`/`setcps(…)` de
 * nível superior (sem tocar no resto do código). Sem essa linha, devolve o código igual: o padrão
 * já toca no andamento compartilhado.
 */
export function withTempoLine(source: string, bpm: number): string {
  const lines = source.split('\n');
  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = depth === 0 ? TEMPO_LINE.exec(line.replace(/\/\/.*$/, '')) : null;
    if (m) {
      const value = m[1] === 'bpm' ? String(bpm) : String(cpsForBpm(bpm));
      const comment = line.match(/\s*\/\/.*$/)?.[0] ?? '';
      lines[i] = line.replace(/\/\/.*$/, '').replace(/(set(?:bpm|cps)\s*\(\s*)[0-9.]+/, `$1${value}`).replace(/\s+$/, '') + comment;
      return lines.join('\n');
    }
    for (const ch of line.replace(/\/\/.*$/, '').replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '')) {
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    }
  }
  return source;
}

/** Andamento explícito do código, em BPM (null quando não há `setbpm`/`setcps`). */
export function codeTempoBpm(cps: number | undefined): number | null {
  return cps === undefined ? null : Math.round(bpmForCps(cps) * 10) / 10;
}

function tempoOf(line: string): number | null {
  const m = TEMPO_LINE.exec(line);
  if (!m) return null;
  const value = Number(m[2]);
  if (!Number.isFinite(value)) return null;
  return m[1] === 'bpm' ? value / 240 : value;
}

/** Texto da linha sem recuo, vírgula final e espaços: chave para religar comentários. */
const anchor = (line: string) => line.trim().replace(/,$/, '').replace(/\s+/g, ' ');

type Notes = {
  leading: string[];
  anchored: { anchor: string; text: string; trailing: boolean }[];
  loose: string[];
  tempo: string | null;
};

function previousNotes(source: string): Notes {
  const lines = source.split('\n');
  const starts: number[] = [];
  lines.reduce((offset, line) => { starts.push(offset); return offset + line.length + 1; }, 0);
  const lineOf = (offset: number) => {
    let i = 0;
    while (i + 1 < starts.length && starts[i + 1] <= offset) i++;
    return i;
  };
  const comments = new Map<number, string>();
  const blocks: string[] = [];
  for (const t of tokenize(source)) {
    if (t.kind !== 'comment') continue;
    if (t.text.startsWith(DETACHED_PREFIX.trim())) continue;
    if (t.text.startsWith('/*')) { blocks.push(t.text); continue; }
    comments.set(lineOf(t.start), t.text);
  }
  const codeOf = (i: number) => {
    const comment = comments.get(i);
    const line = lines[i];
    return comment === undefined ? line : line.slice(0, line.lastIndexOf(comment));
  };
  const notes: Notes = { leading: [], anchored: [], loose: [...blocks], tempo: null };
  let seenCode = false;
  let pending: string[] = [];
  lines.forEach((_, i) => {
    const code = codeOf(i).trim();
    const comment = comments.get(i);
    if (!code) {
      if (comment === undefined) return;
      if (!seenCode) notes.leading.push(comment);
      else pending.push(comment);
      return;
    }
    if (!seenCode && TEMPO_LINE.test(code)) {
      notes.tempo = code;
      if (comment !== undefined) notes.loose.push(comment);
      return;
    }
    seenCode = true;
    for (const text of pending) notes.anchored.push({ anchor: anchor(code), text, trailing: false });
    pending = [];
    if (comment !== undefined) notes.anchored.push({ anchor: anchor(code), text: comment, trailing: true });
  });
  notes.loose.push(...pending);
  return notes;
}

export function describePatternOutput(pattern: Pattern | null): string | null {
  if (!pattern) return null;
  const banks = new Set<number>();
  let hasPreviewOutput = false;
  const visit = (node: Pattern, bank?: number | null) => {
    if (node.type === 'output') {
      // The outer output writes the final target over all events from its child.
      const target = node.target.kind === 'pads' ? node.target.bank : null;
      visit(node.child, bank === undefined ? target : bank);
    } else if (node.type === 'atom') {
      if (bank === null) hasPreviewOutput = true;
      else banks.add(bank ?? 0);
    } else if ('child' in node) {
      if (node.child) visit(node.child, bank);
      else if (node.type === 'control' && (node.name === 's' || node.name === 'note')) {
        if (bank === null) hasPreviewOutput = true;
        else banks.add(bank ?? 0);
      }
    } else {
      childPatterns(node).forEach(child => visit(child, bank));
    }
  };
  visit(pattern);
  if (!banks.size) return hasPreviewOutput ? 'Saída em prévia visual' : null;
  if (hasPreviewOutput) return 'Pads e saídas em prévia';
  const labels = [...banks].sort((a, b) => a - b).map(bank => 'ABCDEFGH'[bank]).filter(Boolean);
  if (!labels.length) return null;
  return labels.length === 1 ? `Usa samples do banco ${labels[0]}` : `Usa samples dos bancos ${labels.join(', ')}`;
}
