import { isPattern, mapPattern, type Param, type Pattern, type Scalar, type Span } from './ast.ts';

/**
 * Mini-notação (`"bd*2 [~ sd] <hh hh*2>"`) → AST, porta em TypeScript da gramática de
 * `ssa-pattern/src/mini.rs`, escrita do zero. Produz a MESMA árvore (inclusive `span` em BYTES
 * UTF-8, sementes de `?` em ordem de leitura e mensagens de erro). O Rust continua a fonte de
 * verdade para o tempo (consulta de eventos); aqui só montamos a árvore. Goldens gerados do Rust:
 * `src/code/fixtures/mini-golden.json` (`node scripts/gen-mini-fixtures.mjs`).
 */

export class MiniParseError extends Error {
  readonly span: Span;
  readonly line: number;
  readonly col: number;
  constructor(message: string, span: Span, line: number, col: number) {
    super(message);
    this.span = span;
    this.line = line;
    this.col = col;
  }
}

type Step = { node: Pattern; weight: number };
const clone = (p: Pattern) => mapPattern(p, n => n);
type Close = { ch: number; open: number } | null;

const C = (s: string) => s.charCodeAt(0);
const isDigit = (c: number | undefined) => c !== undefined && c >= 48 && c <= 57;
const isAlpha = (c: number | undefined) => c !== undefined && ((c >= 65 && c <= 90) || (c >= 97 && c <= 122));
const isAlnum = (c: number | undefined) => isDigit(c) || isAlpha(c);
/** `u8::is_ascii_whitespace`: espaço, \t, \n, \x0C, \r (não inclui \x0B). */
const isWs = (c: number | undefined) => c === 32 || c === 9 || c === 10 || c === 12 || c === 13;
const WORD_EXTRA = new Set([C('#'), C('.'), C(':'), C('_'), C('-'), C("'")]);
const isWordChar = (c: number | undefined) => isAlnum(c) || (c !== undefined && WORD_EXTRA.has(c));
const isBoundary = (c: number | undefined) => c === undefined || isWs(c) || c === C(']') || c === C('>') || c === C(',') || c === C(')');

/** `str::parse::<f64>()` do Rust para os textos possíveis aqui (dígitos, ponto, sinal, expoente). */
const RUST_FLOAT = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
function rustParseFloat(text: string): number | null {
  if (RUST_FLOAT.test(text)) return Number(text);
  if (/^[+-]?(inf|infinity)$/i.test(text)) return text.startsWith('-') ? -Infinity : Infinity;
  if (/^[+-]?nan$/i.test(text)) return Number.NaN;
  return null;
}

/** UTF-8 sem depender de TextEncoder/TextDecoder (disponibilidade varia entre versões do Hermes). */
export function utf8Encode(text: string): Uint8Array {
  const out: number[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
  }
  return Uint8Array.from(out);
}

export function utf8Decode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length;) {
    const b = bytes[i];
    let cp: number;
    let n: number;
    if (b < 0x80) { cp = b; n = 1; }
    else if (b >= 0xf0) { cp = ((b & 7) << 18) | ((bytes[i + 1] & 63) << 12) | ((bytes[i + 2] & 63) << 6) | (bytes[i + 3] & 63); n = 4; }
    else if (b >= 0xe0) { cp = ((b & 15) << 12) | ((bytes[i + 1] & 63) << 6) | (bytes[i + 2] & 63); n = 3; }
    else { cp = ((b & 31) << 6) | (bytes[i + 1] & 63); n = 2; }
    out += String.fromCodePoint(cp);
    i += n;
  }
  return out;
}

class Parser {
  private readonly bytes: Uint8Array;
  private pos = 0;
  private nextSeed = 0;

  constructor(src: string) {
    this.bytes = utf8Encode(src);
  }

  private peek(offset = 0) { return this.bytes[this.pos + offset]; }
  private text(start: number, end: number) { return utf8Decode(this.bytes.subarray(start, end)); }
  private skipWs() { while (isWs(this.peek())) this.pos += 1; }

  private charEnd(at: number) {
    let e = at + 1;
    while (e < this.bytes.length && (this.bytes[e] & 0xc0) === 0x80) e += 1;
    return Math.min(e, this.bytes.length);
  }

  errorAt(message: string, start: number, end: number): MiniParseError {
    const before = this.text(0, Math.min(start, this.bytes.length));
    const lines = before.split('\n');
    return new MiniParseError(message, { start, end }, lines.length, [...lines[lines.length - 1]].length + 1);
  }

  private unexpected(): MiniParseError {
    if (this.pos >= this.bytes.length) return this.errorAt('unexpected end of input', this.pos, this.pos);
    const end = this.charEnd(this.pos);
    return this.errorAt(`unexpected '${this.text(this.pos, end)}'`, this.pos, end);
  }

  parse(): Pattern {
    const pat = this.layers(null, false);
    this.skipWs();
    if (this.pos < this.bytes.length) throw this.errorAt('unexpected character', this.pos, this.charEnd(this.pos));
    return pat;
  }

  private layers(close: Close, alt: boolean): Pattern {
    const layers = [this.sequence(close, alt)];
    for (;;) {
      this.skipWs();
      if (this.peek() === C(',')) {
        this.pos += 1;
        layers.push(this.sequence(close, alt));
      } else break;
    }
    return layers.length === 1 ? layers[0] : { type: 'stack', children: layers };
  }

  private sequence(close: Close, alt: boolean): Pattern {
    const groups: Step[][] = [];
    let current: Step[] = [];
    for (;;) {
      this.skipWs();
      const c = this.peek();
      if (c === undefined) {
        if (close) {
          const opener = close.ch === C(']') ? "unclosed '['" : close.ch === C('>') ? "unclosed '<'" : "unclosed '('";
          throw this.errorAt(opener, close.open, close.open + 1);
        }
        break;
      }
      if (c === C(',')) break;
      if (close && close.ch === c) break;
      if (c === C(']') || c === C('>') || c === C(')')) throw this.unexpected();
      if (c === C('.') && isBoundary(this.peek(1))) {
        this.pos += 1;
        groups.push(current);
        current = [];
        continue;
      }
      if (c === C('_') && isBoundary(this.peek(1))) {
        const at = this.pos;
        this.pos += 1;
        const last = current[current.length - 1];
        if (!last) throw this.errorAt("'_' needs a step before it", at, at + 1);
        last.weight += 1;
        continue;
      }
      if (c === C('!')) {
        const at = this.pos;
        this.pos += 1;
        const last = current[current.length - 1];
        if (!last) throw this.errorAt("'!' needs a step before it", at, at + 1);
        current.push({ node: clone(last.node), weight: last.weight });
        continue;
      }
      current.push(...this.step());
    }
    const hadGroups = groups.length > 0;
    groups.push(current);
    if (hadGroups) {
      const children = groups.map(g => build(g, false));
      return alt ? { type: 'slowcat', children } : { type: 'seq', children };
    }
    return build(groups[0], alt);
  }

  private step(): Step[] {
    let node = this.term();
    let weight = 1;
    let copies = 1;
    for (;;) {
      const c = this.peek();
      if (c === C('*')) {
        this.pos += 1;
        node = { type: 'fast', factor: this.factor(), child: node };
      } else if (c === C('/')) {
        this.pos += 1;
        node = { type: 'slow', factor: this.factor(), child: node };
      } else if (c === C('!')) {
        this.pos += 1;
        if (isDigit(this.peek())) {
          const at = this.pos;
          const n = this.number();
          if (n < 1 || !Number.isInteger(n)) throw this.errorAt("'!' expects a whole number >= 1", at, this.pos);
          copies = n;
        } else {
          copies += 1;
        }
      } else if (c === C('@')) {
        this.pos += 1;
        const at = this.pos;
        weight = this.number();
        if (weight < 0) throw this.errorAt("'@' expects a non-negative weight", at, this.pos);
      } else if (c === C('?')) {
        this.pos += 1;
        const amount = isDigit(this.peek()) || this.peek() === C('.') ? this.number() : 0.5;
        const seed = this.nextSeed;
        this.nextSeed += 1;
        node = { type: 'degradeBy', amount, seed, child: node };
      } else if (c === C('(')) {
        const open = this.pos;
        this.pos += 1;
        const args: Pattern[] = [];
        for (;;) {
          args.push(this.sequence({ ch: C(')'), open }, false));
          this.skipWs();
          const d = this.peek();
          if (d === C(',')) this.pos += 1;
          else if (d === C(')')) { this.pos += 1; break; }
          else throw this.unexpected();
        }
        if (args.length < 2 || args.length > 3) throw this.errorAt('euclid expects (pulses, steps) or (pulses, steps, rotation)', open, this.pos);
        const [pulses, steps, rotation] = args.map(toParam);
        node = { type: 'euclid', pulses, steps, rotation: rotation ?? 0, child: node };
      } else break;
    }
    return Array.from({ length: copies }, (_, i) => ({ node: i === 0 ? node : clone(node), weight }));
  }

  private factor(): Param {
    return toParam(this.term());
  }

  private number(): number {
    const start = this.pos;
    if (this.peek() === C('-')) this.pos += 1;
    while (isDigit(this.peek()) || this.peek() === C('.')) this.pos += 1;
    const end = this.pos > start ? this.pos : Math.min(this.charEnd(start), this.bytes.length);
    const value = rustParseFloat(this.text(start, this.pos));
    if (value === null) throw this.errorAt('expected a number', start, end);
    return value;
  }

  private term(): Pattern {
    const c = this.peek();
    if (c === C('[')) {
      const open = this.pos;
      this.pos += 1;
      const inner = this.layers({ ch: C(']'), open }, false);
      this.pos += 1;
      return inner;
    }
    if (c === C('<')) {
      const open = this.pos;
      this.pos += 1;
      const inner = this.layers({ ch: C('>'), open }, true);
      this.pos += 1;
      return inner;
    }
    if (c === C('~')) {
      this.pos += 1;
      return { type: 'silence' };
    }
    const next = this.peek(1);
    if (isAlnum(c) || c === C('#') || ((c === C('-') || c === C('.')) && (isDigit(next) || next === C('.')))) {
      const start = this.pos;
      this.pos += 1;
      while (isWordChar(this.peek())) this.pos += 1;
      const text = this.text(start, this.pos);
      const numericStart = isDigit(c) || c === C('-') || c === C('.');
      let value: Scalar;
      if (numericStart) {
        const x = rustParseFloat(text);
        if (x === null) throw this.errorAt('invalid number', start, this.pos);
        value = x;
      } else value = text;
      return { type: 'atom', value, span: { start, end: this.pos } };
    }
    throw this.unexpected();
  }
}

function toParam(p: Pattern): Param {
  return p.type === 'atom' && typeof p.value === 'number' && p.id === undefined ? p.value : p;
}

function build(steps: Step[], alt: boolean): Pattern {
  const weighted = steps.some(s => s.weight !== 1);
  const nodes = steps.map(s => s.node);
  const weights = weighted ? steps.map(s => s.weight) : undefined;
  if (alt) return weights ? { type: 'slowcat', children: nodes, weights } : { type: 'slowcat', children: nodes };
  if (nodes.length === 0) return { type: 'silence' };
  if (nodes.length === 1) return nodes[0];
  return weights ? { type: 'seq', children: nodes, weights } : { type: 'seq', children: nodes };
}

/** Faz o parse; lança `MiniParseError` com span (bytes), linha e coluna (caracteres, 1-based). */
export function parseMini(src: string): Pattern {
  return new Parser(src).parse();
}

// ------------------------------------------------------------------ impressor

/** `Display` de `f64` do Rust: dígitos mínimos de ida e volta, NUNCA em notação exponencial. */
export function rustFloat(x: number): string {
  if (Number.isNaN(x)) return 'NaN';
  if (x === Infinity) return 'inf';
  if (x === -Infinity) return '-inf';
  if (Object.is(x, -0)) return '-0';
  const s = String(x);
  const m = /^(-?)(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(s);
  if (!m) return s;
  const [, sign, lead, frac = '', expText] = m;
  const exp = Number(expText);
  const digits = lead + frac;
  if (exp >= 0) {
    const intLen = 1 + exp;
    return sign + (digits.length <= intLen ? digits + '0'.repeat(intLen - digits.length) : `${digits.slice(0, intLen)}.${digits.slice(intLen)}`);
  }
  return `${sign}0.${'0'.repeat(-exp - 1)}${digits}`;
}

function isWord(s: string): boolean {
  if (s.length === 0) return false;
  const bytes = utf8Encode(s);
  return (isAlpha(bytes[0]) || bytes[0] === C('#')) && bytes.every(b => isWordChar(b));
}

const paramIsMini = (p: Param) => (isPattern(p) ? isMini(p) : Number.isFinite(p));

/** `true` quando a árvore pode ser escrita em mini-notação (ids são ignorados). */
export function isMini(p: Pattern): boolean {
  switch (p.type) {
    case 'silence': return true;
    case 'atom': return typeof p.value === 'number' ? Number.isFinite(p.value) : isWord(p.value);
    case 'seq': case 'slowcat':
      return p.children.every(isMini) && (!p.weights || (p.weights.length === p.children.length && p.weights.every(w => Number.isFinite(w) && w >= 0)));
    case 'stack': return p.children.length > 0 && p.children.every(isMini);
    case 'fast': case 'slow': return paramIsMini(p.factor) && isMini(p.child);
    case 'euclid': return paramIsMini(p.pulses) && paramIsMini(p.steps) && paramIsMini(p.rotation) && isMini(p.child);
    case 'degradeBy': return typeof p.amount === 'number' && Number.isFinite(p.amount) && p.amount >= 0 && isMini(p.child);
    default: return false;
  }
}

/** Imprime em mini-notação, ou `null` se não for expressável. */
export function printMini(p: Pattern): string | null {
  if (!isMini(p)) return null;
  return p.type === 'stack' ? p.children.map(seqLevel).join(', ') : seqLevel(p);
}

function weightedSteps(children: Pattern[], weights: number[] | undefined): string {
  return children.map((c, i) => {
    const w = weights?.[i] ?? 1;
    return w === 1 ? step(c) : `${step(c)}@${rustFloat(w)}`;
  }).join(' ');
}

function seqLevel(p: Pattern): string {
  return p.type === 'seq' && p.children.length > 1 ? weightedSteps(p.children, p.weights) : step(p);
}

function paramTerm(p: Param): string {
  if (!isPattern(p)) return rustFloat(p);
  return p.type === 'fast' || p.type === 'slow' || p.type === 'euclid' || p.type === 'degradeBy' ? `[${step(p)}]` : step(p);
}

function paramSeq(p: Param): string {
  if (!isPattern(p)) return rustFloat(p);
  return p.type === 'stack' ? step(p) : seqLevel(p);
}

function step(p: Pattern): string {
  switch (p.type) {
    case 'silence': return '~';
    case 'atom': return typeof p.value === 'number' ? rustFloat(p.value) : p.value;
    case 'seq': return p.children.length === 0 ? '~' : `[${weightedSteps(p.children, p.weights)}]`;
    case 'stack': return `[${p.children.map(seqLevel).join(', ')}]`;
    case 'slowcat': return `<${weightedSteps(p.children, p.weights)}>`;
    case 'fast': return `${step(p.child)}*${paramTerm(p.factor)}`;
    case 'slow': return `${step(p.child)}/${paramTerm(p.factor)}`;
    case 'euclid': {
      const rot = typeof p.rotation === 'number' && p.rotation === 0 ? '' : `,${paramSeq(p.rotation)}`;
      return `${step(p.child)}(${paramSeq(p.pulses)},${paramSeq(p.steps)}${rot})`;
    }
    case 'degradeBy':
      if (typeof p.amount !== 'number') return step(p.child);
      return p.amount === 0.5 ? `${step(p.child)}?` : `${step(p.child)}?${rustFloat(p.amount)}`;
    default: return '~';
  }
}
