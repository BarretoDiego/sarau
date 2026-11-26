import { isPattern, type Param, type Pattern } from './ast.ts';
import { isMini, printMini, rustFloat } from './mini.ts';

/**
 * Impressão legível do código gerado pelos Nós (achado #18 do conselho de UX).
 *
 * Produz exatamente os mesmos tokens de `printCode` (`print.ts`, espelho do `print.rs`), mas
 * quebra linhas: `stack(…)` com mais de uma camada sempre uma camada por linha; outras chamadas
 * e cadeias de métodos quebram quando passam da largura. `flatDoc(toDoc(p)) === printCode(p)`.
 */

export type Doc =
  | { t: 'text'; s: string }
  | { t: 'group'; open: string; close: string; items: Doc[]; force?: boolean }
  | { t: 'chain'; base: Doc; calls: Call[] }
  | { t: 'arrow'; param: string; body: Doc };
type Call = { name: string; args: Doc[] };

export const FORMAT_WIDTH = 64;

const NAMES = ['x', 'y', 'z', 'w'];
const variable = (depth: number) => NAMES[Math.max(0, depth - 1)] ?? `x${depth}`;
const quote = (s: string) => JSON.stringify(s);
const jsonScalar = (v: number | string) => (typeof v === 'string' ? JSON.stringify(v) : Number.isFinite(v) ? (Number.isInteger(v) ? `${rustFloat(v)}.0` : rustFloat(v)) : 'null');
const text = (s: string): Doc => ({ t: 'text', s });
const group = (head: string, items: Doc[], force = false): Doc => ({ t: 'group', open: `${head}(`, close: ')', items, force });

const arg = (p: Param, depth: number): Doc => (isPattern(p) ? toDoc(p, depth) : text(rustFloat(p)));

function transform(t: Pattern, depth: number): Doc {
  return t.type === 'fn' ? { t: 'arrow', param: variable(depth + 1), body: toDoc(t.body, depth + 1) } : { t: 'arrow', param: '_', body: toDoc(t, depth) };
}

function method(child: Pattern, depth: number, name: string, args: Doc[]): Doc {
  return chainOf(toDoc(child, depth), name, args);
}

function chainOf(base: Doc, name: string, args: Doc[]): Doc {
  return base.t === 'chain' ? { ...base, calls: [...base.calls, { name, args }] } : { t: 'chain', base, calls: [{ name, args }] };
}

const weighted = (children: Pattern[], weights: number[], depth: number) =>
  children.map((c, i) => ({ t: 'group', open: '[', close: ']', items: [text(rustFloat(weights[i] ?? 1)), toDoc(c, depth)] }) as Doc);

/** AST → documento de layout (mesma estrutura de `code()` em `print.ts`). */
export function toDoc(p: Pattern, depth = 0): Doc {
  if (p.type !== 'arg' && isMini(p)) {
    const m = printMini(p);
    if (m !== null) return text(quote(m));
  }
  switch (p.type) {
    case 'silence': return text('silence');
    case 'atom': return text(`pure(${jsonScalar(p.value)})`);
    case 'seq': return p.weights ? group('timeCat', weighted(p.children, p.weights, depth)) : group('seq', p.children.map(c => toDoc(c, depth)));
    case 'stack': return group('stack', p.children.map(c => toDoc(c, depth)), p.children.length > 1);
    case 'slowcat': {
      if (!p.weights) return group('cat', p.children.map(c => toDoc(c, depth)));
      const total = p.weights.filter(w => w > 0).reduce((a, b) => a + b, 0);
      return chainOf(group('timeCat', weighted(p.children, p.weights, depth)), 'slow', [text(rustFloat(total))]);
    }
    case 'fast': case 'slow': return method(p.child, depth, p.type, [arg(p.factor, depth)]);
    case 'early': case 'late': return method(p.child, depth, p.type, [arg(p.amount, depth)]);
    case 'rev': return method(p.child, depth, 'rev', []);
    case 'ply': return method(p.child, depth, 'ply', [arg(p.n, depth)]);
    case 'euclid':
      return typeof p.rotation === 'number' && p.rotation === 0
        ? method(p.child, depth, 'euclid', [arg(p.pulses, depth), arg(p.steps, depth)])
        : method(p.child, depth, 'euclidRot', [arg(p.pulses, depth), arg(p.steps, depth), arg(p.rotation, depth)]);
    case 'degradeBy': return method(p.child, depth, 'degradeBy', [arg(p.amount, depth)]);
    case 'every': return method(p.child, depth, 'every', [arg(p.n, depth), transform(p.transform, depth)]);
    case 'off': return method(p.child, depth, 'off', [arg(p.amount, depth), transform(p.transform, depth)]);
    case 'struct': return method(p.child, depth, 'struct', [toDoc(p.mask, depth)]);
    case 'control': return p.child ? method(p.child, depth, p.name, [arg(p.value, depth)]) : group(p.name, [arg(p.value, depth)]);
    case 'output':
      switch (p.target.kind) {
        case 'pads': return method(p.child, depth, 'pads', [text(String(p.target.bank))]);
        case 'inst': return method(p.child, depth, 'inst', [text(quote(p.target.id))]);
        case 'track': return method(p.child, depth, 'track', [text(quote(p.target.name))]);
      }
      break;
    case 'fn': return transform(p, depth);
    case 'arg': return text(variable(depth));
  }
  return text('silence');
}

/** Uma linha só (idêntico a `printCode`). */
export function flatDoc(d: Doc): string {
  switch (d.t) {
    case 'text': return d.s;
    case 'group': return d.open + d.items.map(flatDoc).join(', ') + d.close;
    case 'chain': return flatDoc(d.base) + d.calls.map(c => `.${c.name}(${c.args.map(flatDoc).join(', ')})`).join('');
    case 'arrow': return `${d.param} => ${flatDoc(d.body)}`;
  }
}

const forced = (d: Doc): boolean => {
  switch (d.t) {
    case 'text': return false;
    case 'group': return Boolean(d.force) || d.items.some(forced);
    case 'chain': return forced(d.base) || d.calls.some(c => c.args.some(forced));
    case 'arrow': return forced(d.body);
  }
};

const pad = (n: number) => ' '.repeat(n);
const lastLineLength = (s: string) => s.length - s.lastIndexOf('\n') - 1;

/**
 * `indent` = recuo da linha onde o documento começa; `col` = coluna onde ele começa.
 * Devolve o texto com quebras; linhas seguintes já trazem o recuo absoluto.
 */
function pretty(d: Doc, indent: number, col: number, width: number): string {
  const flat = flatDoc(d);
  if (!forced(d) && col + flat.length <= width) return flat;
  switch (d.t) {
    case 'text': return d.s;
    case 'arrow': {
      const head = `${d.param} => `;
      return head + pretty(d.body, indent, col + head.length, width);
    }
    case 'group': {
      if (!d.items.length) return flat;
      const inner = indent + 2;
      const items = d.items.map(item => pad(inner) + pretty(item, inner, inner, width));
      return `${d.open}\n${items.join(',\n')}\n${pad(indent)}${d.close}`;
    }
    case 'chain': {
      const base = pretty(d.base, indent, col, width);
      const callText = (c: Call, at: number) => {
        const open = `.${c.name}(`;
        let out = open;
        let column = at + open.length;
        c.args.forEach((a, i) => {
          if (i > 0) { out += ', '; column += 2; }
          const piece = pretty(a, indent + 2, column, width);
          out += piece;
          column = piece.includes('\n') ? lastLineLength(piece) : column + piece.length;
        });
        return `${out})`;
      };
      const inline = d.calls.map(c => `.${c.name}(${c.args.map(flatDoc).join(', ')})`).join('');
      const baseEnd = base.includes('\n') ? lastLineLength(base) : col + base.length;
      // Base quebrada (`stack(\n…\n)`): as chamadas curtas ficam coladas ao `)`.
      if (base.includes('\n') && !d.calls.some(c => c.args.some(forced)) && baseEnd + inline.length <= width) return base + inline;
      if (!base.includes('\n') && d.calls.length === 1) return base + callText(d.calls[0], baseEnd);
      return base + d.calls.map(c => `\n${pad(indent + 2)}${callText(c, indent + 2)}`).join('');
    }
  }
}

/** Código do padrão em várias linhas, com recuo de dois espaços. */
export function formatCode(p: Pattern, width = FORMAT_WIDTH): string {
  return pretty(toDoc(p), 0, 0, width);
}

/** Código de uma linha só, para comentários (`// nó desconectado: …`). */
export function inlineCode(p: Pattern): string {
  return flatDoc(toDoc(p));
}
