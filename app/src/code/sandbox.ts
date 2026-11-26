import { countNodes, mapPattern, type Pattern } from './ast.ts';
import { createDsl, isBuilder, PatternBuilder, setDslHooks } from './dsl.ts';
import { MiniParseError, parseMini, utf8Encode } from './mini.ts';

/**
 * Avaliação do código do usuário (Modo Código, codigo.md §2 e §6.6).
 *
 * Camadas de proteção:
 * 1. **Reescrita com tokenizador:** strings com aspas duplas e crases sem `${}` viram mini-notação
 *    (`"bd sd".fast(2)` funciona, como no Strudel); todo `while (…)`/`for (…;…;…)` ganha uma guarda
 *    de prazo no teste do laço; identificadores perigosos (`eval`, `Function`, `constructor`,
 *    `__proto__`, `prototype`, `globalThis`, `import`, `require`…) e regex literais são recusados.
 * 2. **Escopo congelado:** `new Function` em modo estrito, com a DSL e uma lista curta de globais
 *    seguros (`Math`, `Number`…); TODOS os outros nomes do objeto global são sombreados com `undefined`
 *    (sem `fetch`, `XMLHttpRequest`, `setTimeout`, módulos nativos…).
 * 3. **Construtores desligados durante a execução:** `Function.prototype.constructor` (e de async e
 *    generator) fica `undefined` enquanto o código roda, fechando `(() => {}).constructor("…")`.
 * 4. **Prazo e tamanho:** 200 ms (padrão) e 20 000 nós; cada operação da DSL e cada volta de laço confere.
 * 5. **Saída só dados:** o resultado é copiado como JSON da AST — nenhuma função do usuário sobrevive.
 *
 * Limitação documentada: roda na thread JS do app (não há um segundo runtime isolado aqui). Laços,
 * a DSL e a recursão (estouro de pilha) param; uma única operação nativa lenta (ex.: `"x".repeat(1e9)`)
 * não é interrompível. Quando o módulo nativo existir, a avaliação pode ir para um runtime de worklet.
 */

export type CodeError = { message: string; line: number; col: number; endLine: number; endCol: number };
export type MiniRange = { start: number; end: number; source: string };
export type EvalResult =
  | { ok: true; pattern: Pattern; cps?: number; miniRanges: MiniRange[]; ms: number }
  | { ok: false; error: CodeError; miniRanges: MiniRange[] };

export type EvalOptions = { timeoutMs?: number; maxNodes?: number; now?: () => number };

const SAFE_GLOBALS = new Set(['Math', 'Number', 'String', 'Array', 'Boolean', 'JSON', 'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'Infinity', 'NaN', 'undefined', 'console']);
// Hermes reserves this identifier, including in generated Function parameter lists.
const ENGINE_RESERVED = new Set(['$SHBuiltin']);
const FORBIDDEN = new Set(['eval', 'Function', 'constructor', '__proto__', 'prototype', 'globalThis', 'global', 'window', 'self', 'import', 'require', 'arguments', 'Reflect', 'Proxy', 'with', 'debugger', 'Object', 'Symbol', 'WebAssembly', 'process', ...ENGINE_RESERVED]);
const RESERVED = new Set(['break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof', 'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void', 'while', 'with', 'yield', 'let', 'static', 'implements', 'interface', 'package', 'private', 'protected', 'public', 'await', 'eval', 'arguments']);
const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

class GuardError extends Error {}
class PositionedError extends Error {
  readonly at: number;
  readonly end: number;
  constructor(message: string, at: number, end: number) {
    super(message);
    this.at = at;
    this.end = end;
  }
}

type Token = { kind: 'ident' | 'string' | 'template' | 'number' | 'punct' | 'comment' | 'ws' | 'regex'; text: string; start: number; end: number };

/** Tokenizador mínimo de JS (o suficiente para reescrever com segurança e para o realce do editor). */
export function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  let prevSignificant: Token | null = null;
  const push = (kind: Token['kind'], start: number, end: number) => {
    const t = { kind, text: src.slice(start, end), start, end };
    out.push(t);
    if (kind !== 'ws' && kind !== 'comment') prevSignificant = t;
  };
  while (i < src.length) {
    const c = src[i];
    const start = i;
    if (/\s/.test(c)) {
      while (i < src.length && /\s/.test(src[i])) i++;
      push('ws', start, i);
    } else if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      push('comment', start, i);
    } else if (c === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      i = close < 0 ? src.length : close + 2;
      push('comment', start, i);
    } else if (c === '"' || c === "'") {
      i++;
      while (i < src.length && src[i] !== c && src[i] !== '\n') i += src[i] === '\\' ? 2 : 1;
      i = Math.min(src.length, i + 1);
      push('string', start, i);
    } else if (c === '`') {
      i++;
      while (i < src.length && src[i] !== '`') i += src[i] === '\\' ? 2 : 1;
      i = Math.min(src.length, i + 1);
      push('template', start, i);
    } else if (/[A-Za-z_$]/.test(c)) {
      while (i < src.length && /[A-Za-z0-9_$]/.test(src[i])) i++;
      push('ident', start, i);
    } else if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      while (i < src.length && /[0-9A-Za-z_.]/.test(src[i])) i++;
      push('number', start, i);
    } else if (c === '/') {
      const p = prevSignificant as Token | null;
      const regexContext = !p || (p.kind === 'punct' && !/[)\]}]/.test(p.text)) || (p.kind === 'ident' && /^(return|typeof|case|do|else|in|of|new|delete|void|throw)$/.test(p.text));
      i++;
      if (regexContext) {
        while (i < src.length && src[i] !== '/' && src[i] !== '\n') i += src[i] === '\\' ? 2 : 1;
        i = Math.min(src.length, i + 1);
        while (i < src.length && /[a-z]/.test(src[i])) i++;
        push('regex', start, i);
      } else push('punct', start, i);
    } else {
      i++;
      push('punct', start, i);
    }
  }
  return out;
}

/** Converte um deslocamento (em caracteres) em linha/coluna 1-based. */
export function lineCol(src: string, offset: number) {
  const before = src.slice(0, Math.max(0, Math.min(offset, src.length)));
  const lines = before.split('\n');
  return { line: lines.length, col: lines[lines.length - 1].length + 1 };
}

const PREFIX = '"use strict";\n';

/** Reescreve o código. Devolve o código transformado e as faixas de mini-notação (para o realce). */
export function rewrite(src: string) {
  const tokens = tokenize(src);
  const miniRanges: MiniRange[] = [];
  const significant = tokens.filter(t => t.kind !== 'ws' && t.kind !== 'comment');
  for (const t of significant) {
    if (t.kind === 'ident' && FORBIDDEN.has(t.text)) throw new PositionedError(`"${t.text}" não é permitido no Modo Código`, t.start, t.end);
    if (t.kind === 'regex') throw new PositionedError('expressões regulares não são permitidas', t.start, t.end);
    if (t.kind === 'template' && t.text.includes('${')) throw new PositionedError('use + para juntar textos (sem ${…})', t.start, t.end);
  }
  // Insere guardas nos testes de laço: while (C) → while (__guard() && (C)); for (A; B; C) → for (A; __guard() && (B); C).
  const inserts: { at: number; text: string }[] = [];
  for (let k = 0; k < significant.length; k++) {
    const t = significant[k];
    if (t.kind !== 'ident' || (t.text !== 'while' && t.text !== 'for')) continue;
    const open = significant[k + 1];
    if (!open || open.text !== '(') continue;
    let depth = 0;
    let close = -1;
    const semis: number[] = [];
    for (let j = k + 1; j < significant.length; j++) {
      const u = significant[j];
      if (u.text === '(' || u.text === '[' || u.text === '{') depth++;
      else if (u.text === ')' || u.text === ']' || u.text === '}') { depth--; if (depth === 0) { close = j; break; } }
      else if (u.text === ';' && depth === 1) semis.push(j);
    }
    if (close < 0) continue;
    if (t.text === 'while') {
      inserts.push({ at: open.end, text: '__guard() && (' }, { at: significant[close].start, text: ')' });
    } else if (semis.length === 2) {
      const a = significant[semis[0]];
      const b = significant[semis[1]];
      const empty = semis[1] === semis[0] + 1;
      inserts.push(empty ? { at: a.end, text: ' __guard() ' } : { at: a.end, text: ' __guard() && (' });
      if (!empty) inserts.push({ at: b.start, text: ')' });
    }
  }
  // Strings com aspas duplas e crases → __mini(texto, posição).
  const replaces: { start: number; end: number; text: string }[] = [];
  for (const t of significant) {
    if ((t.kind === 'string' && t.text.startsWith('"')) || t.kind === 'template') {
      let value: string;
      try {
        value = t.kind === 'string' ? (JSON.parse(t.text) as string) : t.text.slice(1, -1).replace(/\\`/g, '`');
      } catch {
        throw new PositionedError('string mal formada', t.start, t.end);
      }
      miniRanges.push({ start: t.start, end: t.end, source: value });
      replaces.push({ start: t.start, end: t.end, text: `__mini(${JSON.stringify(value)}, ${t.start + 1})` });
    }
  }
  const edits = [
    ...inserts.map(x => ({ start: x.at, end: x.at, text: x.text })),
    ...replaces,
  ].sort((a, b) => b.start - a.start || b.end - a.end);
  let code = src;
  for (const e of edits) code = code.slice(0, e.start) + e.text + code.slice(e.end);
  return {
    code,
    miniRanges,
    sourceOffset(offset: number) {
      let shift = 0;
      for (let index = edits.length - 1; index >= 0; index--) {
        const edit = edits[index];
        const start = edit.start + shift;
        if (offset < start) break;
        if (offset < start + edit.text.length) return edit.start;
        shift += edit.text.length - (edit.end - edit.start);
      }
      return offset - shift;
    },
  };
}

function shadowNames(dslNames: string[]): string[] {
  const names = new Set<string>();
  let obj: object | null = globalThis;
  while (obj && obj !== Object.prototype) {
    for (const name of Object.getOwnPropertyNames(obj)) names.add(name);
    obj = Object.getPrototypeOf(obj) as object | null;
  }
  ['fetch', 'XMLHttpRequest', 'WebSocket', 'setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask', 'requestAnimationFrame', 'navigator', 'location', 'nativeModuleProxy', 'HermesInternal', 'performance', 'Promise', 'Date', 'Intl'].forEach(n => names.add(n));
  return [...names].filter(n => IDENT.test(n) && !RESERVED.has(n) && !ENGINE_RESERVED.has(n) && !SAFE_GLOBALS.has(n) && !dslNames.includes(n) && !n.startsWith('__'));
}

function withConstructorsDisabled<T>(run: () => T): T {
  const protos = [Function.prototype, Object.getPrototypeOf(async () => {}), Object.getPrototypeOf(function* () {})].filter(Boolean) as object[];
  const saved = protos.map(p => Object.getOwnPropertyDescriptor(p, 'constructor'));
  protos.forEach(p => { try { Object.defineProperty(p, 'constructor', { value: undefined, configurable: true, writable: true }); } catch { /* imutável no runtime */ } });
  try {
    return run();
  } finally {
    protos.forEach((p, i) => { const d = saved[i]; if (d) try { Object.defineProperty(p, 'constructor', d); } catch { /* idem */ } });
  }
}

function locateRuntimeError(error: unknown, src: string, userLine: ((bodyLine: number) => number | null) | null): { at: number; end: number } | null {
  const stack = error instanceof Error ? String(error.stack ?? '') : '';
  const m = /<anonymous>:(\d+):(\d+)/.exec(stack) ?? /eval.*?:(\d+):(\d+)/.exec(stack);
  if (!m || !userLine) return null;
  // `new Function` põe 2 linhas de cabeçalho (`function anonymous(…\n) {\n`) antes do corpo.
  const line = userLine(Number(m[1]) - 2);
  if (line === null || line < 1) return null;
  const lines = src.split('\n');
  if (line > lines.length) return null;
  const at = lines.slice(0, line - 1).reduce((sum, l) => sum + l.length + 1, 0) + Math.max(0, Number(m[2]) - 1);
  return { at: Math.min(at, src.length), end: Math.min(at + 1, src.length) };
}

function toCodeError(src: string, message: string, at: number, end: number): CodeError {
  const a = lineCol(src, at);
  const b = lineCol(src, Math.max(end, at + 1));
  return { message, line: a.line, col: a.col, endLine: b.line, endCol: b.col };
}

function locateSyntaxError(src: string, raw: string, rewritten?: ReturnType<typeof rewrite>): CodeError {
  // Hermes reports a generated line and column before the diagnostic text.
  const generated = /^\s*(\d+):(\d+):\s*/.exec(raw);
  const diagnostic = generated ? raw.slice(generated[0].length) : raw;
  const endOfCode = src.trimEnd().length;
  if (/unexpected end of (input|file)|end of file/i.test(diagnostic)
    || /[(\[{,=]$/.test(src.slice(0, endOfCode))) {
    return toCodeError(src, 'Expressão incompleta. Revise os delimitadores.', endOfCode, endOfCode);
  }

  let at = 0;
  if (generated && rewritten) {
    const lines = rewritten.code.split('\n');
    // The final compilation attempt puts the source after the signature and strict-mode line.
    const line = Math.min(lines.length, Math.max(1, Number(generated[1]) - 2));
    const column = Math.min(lines[line - 1].length, Math.max(0, Number(generated[2]) - 1));
    const offset = lines.slice(0, line - 1).reduce((sum, content) => sum + content.length + 1, column);
    at = rewritten.sourceOffset(offset);
  }
  return toCodeError(src, 'Sintaxe inválida. Revise o trecho destacado.', at, at + 1);
}

const STATEMENT_KEYWORDS = /^(const|let|var|function|if|for|while|do|return|switch|try|throw|class|import|export)\b/;

/**
 * Compila o código devolvendo o valor da ÚLTIMA expressão de nível superior (como um REPL):
 * tenta a expressão inteira; senão acrescenta `return (…)` ao último comando que for expressão.
 */
type Compiled = { fn: (...args: unknown[]) => unknown; userLine: (bodyLine: number) => number | null };

function compile(names: string[], code: string): Compiled {
  // Corpo = PREFIX (1 linha) + partes; `userLine` converte a linha do corpo na linha do usuário.
  const build = (parts: { text: string; firstUserLine: number | null }[]): Compiled => {
    const map: (number | null)[] = [null];
    for (const part of parts) {
      const n = part.text.split('\n').length;
      for (let i = 0; i < n; i++) map.push(part.firstUserLine === null ? null : part.firstUserLine + i);
    }
    const body = PREFIX + parts.map(x => x.text).join('\n');
    const fn = new Function(...names, body) as Compiled['fn'];
    return { fn, userLine: line => map[line - 1] ?? null };
  };
  const trimmed = code.replace(/[\s;]+$/, '');
  try {
    return build([{ text: 'return (', firstUserLine: null }, { text: trimmed, firstUserLine: 1 }, { text: ');', firstUserLine: null }]);
  } catch { /* não é uma expressão única */ }
  const tokens = tokenize(trimmed).filter(t => t.kind !== 'comment');
  const starts: number[] = [];
  let depth = 0;
  let last: Token | null = null;
  let sawNewline = false;
  for (const t of tokens) {
    if (t.kind === 'ws') { if (t.text.includes('\n')) sawNewline = true; continue; }
    const prev = last as Token | null;
    const continues = prev !== null && /^([.,+\-*/%&|?:=([{]|=>)$/.test(prev.text);
    if (depth === 0 && prev !== null && (prev.text === ';' || prev.text === '}' || (sawNewline && !continues && t.text !== '.' && t.text !== ')'))) starts.push(t.start);
    if (t.text === '(' || t.text === '[' || t.text === '{') depth++;
    else if (t.text === ')' || t.text === ']' || t.text === '}') depth = Math.max(0, depth - 1);
    last = t;
    sawNewline = false;
  }
  for (let k = starts.length - 1; k >= 0; k--) {
    const before = trimmed.slice(0, starts[k]);
    const after = trimmed.slice(starts[k]);
    if (STATEMENT_KEYWORDS.test(after)) break;
    const afterLine = before.split('\n').length;
    try {
      return build([{ text: before, firstUserLine: 1 }, { text: 'return (', firstUserLine: null }, { text: after, firstUserLine: afterLine }, { text: ');', firstUserLine: null }]);
    } catch { /* tenta o anterior */ }
  }
  return build([{ text: code, firstUserLine: 1 }]);
}

/** Converte span de BYTES (mini) em deslocamento de caracteres dentro do texto. */
function byteToChar(text: string, byte: number): number {
  let bytes = 0;
  let chars = 0;
  for (const ch of text) {
    if (bytes >= byte) break;
    bytes += utf8Encode(ch).length;
    chars += ch.length;
  }
  return chars;
}

/** Avalia o código e devolve a AST (ou o erro com linha/coluna para o sublinhado). */
export function evaluate(src: string, options: EvalOptions = {}): EvalResult {
  const now = options.now ?? (() => Date.now());
  const timeoutMs = options.timeoutMs ?? 200;
  const maxNodes = options.maxNodes ?? 20_000;
  const started = now();
  let miniRanges: MiniRange[] = [];
  let ops = 0;
  let laps = 0;
  const overTime = () => now() - started > timeoutMs;
  /** Chamado a cada operação da DSL: limite de tamanho + prazo. */
  const guard = () => {
    ops += 1;
    if (ops > maxNodes * 4) throw new GuardError('padrão grande demais');
    if ((ops & 63) === 0 && overTime()) throw new GuardError(`o código passou de ${timeoutMs} ms (laço infinito?)`);
    return true;
  };
  /** Chamado a cada volta de laço: só prazo. */
  const loopGuard = () => {
    laps += 1;
    if ((laps & 255) === 0 && overTime()) throw new GuardError(`o código passou de ${timeoutMs} ms (laço infinito?)`);
    return true;
  };
  const state: { cps?: number; played: Pattern[] } = { played: [] };
  let mapper: ((bodyLine: number) => number | null) | null = null;
  let rewritten: ReturnType<typeof rewrite> | undefined;
  try {
    rewritten = rewrite(src);
    miniRanges = rewritten.miniRanges;
    const dsl = createDsl(state) as Record<string, unknown>;
    const miniAt = (source: string, offset: number) => {
      try {
        return parseMini(source);
      } catch (e) {
        if (e instanceof MiniParseError) {
          const startChar = offset + byteToChar(source, e.span.start);
          const endChar = offset + byteToChar(source, e.span.end);
          throw new PositionedError(e.message, startChar, endChar);
        }
        throw e;
      }
    };
    const scope: Record<string, unknown> = {
      ...dsl,
      __guard: loopGuard,
      __mini: (source: string, offset: number) => {
        guard();
        try {
          return new PatternBuilder(miniAt(source, offset), source);
        } catch (error) {
          // Erro adiado: `pure("…")`, `.inst("…")` e `.track("…")` aceitam texto que não é mini-notação.
          if (error instanceof PositionedError) return new PatternBuilder(null, source, error);
          throw error;
        }
      },
      console: Object.freeze({ log: () => {}, warn: () => {}, error: () => {} }),
    };
    const shadow = shadowNames(Object.keys(scope));
    const names = [...Object.keys(scope), ...shadow];
    const values = [...Object.values(scope), ...shadow.map(() => undefined)];
    setDslHooks({ tick: guard });
    let value: unknown;
    try {
      const compiled = compile(names, rewritten.code);
      mapper = compiled.userLine;
      value = withConstructorsDisabled(() => compiled.fn.apply(undefined, values));
    } finally {
      setDslHooks({});
    }
    let pattern: Pattern | null = null;
    if (isBuilder(value)) pattern = value.ast;
    else if (typeof value === 'string') pattern = parseMini(value);
    if (state.played.length > 0) {
      const layers = pattern && !state.played.includes(pattern) ? [...state.played, pattern] : state.played;
      pattern = layers.length === 1 ? layers[0] : { type: 'stack', children: layers };
    }
    if (!pattern) throw new PositionedError('o código precisa terminar num padrão (ex.: s("bd sd"))', Math.max(0, src.length - 1), src.length);
    // Só dados: cópia profunda via JSON (descarta qualquer coisa que não seja AST).
    const copy = mapPattern(JSON.parse(JSON.stringify(pattern)) as Pattern, n => n);
    if (countNodes(copy) > maxNodes) throw new GuardError('padrão grande demais');
    return { ok: true, pattern: copy, cps: state.cps, miniRanges, ms: now() - started };
  } catch (error) {
    if (error instanceof PositionedError) return { ok: false, error: toCodeError(src, error.message, error.at, error.end), miniRanges };
    if (error instanceof SyntaxError && !mapper) {
      return { ok: false, error: locateSyntaxError(src, error.message, rewritten), miniRanges };
    }
    const message = error instanceof GuardError ? error.message : error instanceof Error ? `${error.name === 'Error' ? '' : `${error.name}: `}${error.message}` : String(error);
    const pos = locateRuntimeError(error, src, mapper);
    if (pos) return { ok: false, error: toCodeError(src, message, pos.at, pos.end), miniRanges };
    return { ok: false, error: { message, line: 1, col: 1, endLine: 1, endCol: 2 }, miniRanges };
  }
}
