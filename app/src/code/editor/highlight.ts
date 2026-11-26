import { DSL_NAMES, METHOD_NAMES } from '../dsl.ts';
import { tokenize } from '../sandbox.ts';

export type SegmentKind = 'plain' | 'function' | 'method' | 'mini' | 'string' | 'number' | 'comment' | 'keyword' | 'punct';
export type Segment = { text: string; kind: SegmentKind; start: number; end: number; error?: boolean };

const KEYWORDS = new Set(['const', 'let', 'var', 'for', 'while', 'do', 'if', 'else', 'return', 'function', 'true', 'false', 'null', 'undefined', 'new', 'of', 'in']);
const FUNCTIONS = new Set(DSL_NAMES);
const METHODS = new Set(METHOD_NAMES);

/** Segmentos coloridos do código (mesmo tokenizador do sandbox), com a faixa de erro marcada. */
export function highlight(src: string, error?: { start: number; end: number } | null): Segment[] {
  const tokens = tokenize(src);
  const out: Segment[] = [];
  let prev = '';
  for (const t of tokens) {
    let kind: SegmentKind = 'plain';
    if (t.kind === 'comment') kind = 'comment';
    else if (t.kind === 'number') kind = 'number';
    else if (t.kind === 'template' || (t.kind === 'string' && t.text.startsWith('"'))) kind = 'mini';
    else if (t.kind === 'string') kind = 'string';
    else if (t.kind === 'ident') kind = KEYWORDS.has(t.text) ? 'keyword' : prev === '.' && METHODS.has(t.text) ? 'method' : FUNCTIONS.has(t.text) ? 'function' : 'plain';
    else if (t.kind === 'punct') kind = 'punct';
    if (t.kind !== 'ws' && t.kind !== 'comment') prev = t.text;
    pushSplit(out, { text: t.text, kind, start: t.start, end: t.end }, error);
  }
  return out;
}

/** Divide um segmento nas bordas do erro, para sublinhar só a faixa exata. */
function pushSplit(out: Segment[], seg: Segment, error?: { start: number; end: number } | null) {
  if (!error || seg.end <= error.start || seg.start >= error.end) {
    out.push(seg);
    return;
  }
  const cuts = [seg.start, Math.max(seg.start, error.start), Math.min(seg.end, error.end), seg.end];
  for (let i = 0; i < 3; i++) {
    const [a, b] = [cuts[i], cuts[i + 1]];
    if (b > a) out.push({ ...seg, text: seg.text.slice(a - seg.start, b - seg.start), start: a, end: b, error: i === 1 });
  }
}

/** Deslocamento (caracteres) de uma linha/coluna 1-based. */
export function offsetOf(src: string, line: number, col: number): number {
  const lines = src.split('\n');
  let offset = 0;
  for (let i = 0; i < Math.min(line - 1, lines.length); i++) offset += lines[i].length + 1;
  return Math.min(src.length, offset + Math.max(0, col - 1));
}

/** Sugestões para o autocompletar: métodos depois de ".", funções no resto, filtradas pelo prefixo. */
export function completions(src: string, cursor: number): { prefix: string; items: string[]; method: boolean } {
  const before = src.slice(0, cursor);
  const m = /([A-Za-z_$][A-Za-z0-9_$]*)?$/.exec(before);
  const prefix = m?.[1] ?? '';
  const charBefore = before[before.length - prefix.length - 1];
  const method = charBefore === '.';
  const pool = method ? METHOD_NAMES : DSL_NAMES.filter(n => n !== 'mini');
  const items = pool.filter(name => name.startsWith(prefix) && name !== prefix).slice(0, 24);
  return { prefix, items, method };
}
