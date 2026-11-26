import { isPattern, type OutputTarget, type Param, type Pattern } from './ast.ts';
import { parseMini } from './mini.ts';

/**
 * DSL estilo Strudel. As funções NÃO tocam som: só montam a AST canônica do `ssa-pattern`
 * (mesma forma que o Rust gera nos builders de `ast.rs`). Strings viram mini-notação.
 *
 *   s("bd*2 [~ sd] hh*4").bank("acervo:kit-808").every(4, x => x.rev()).pads(0)
 */

/** Hook do sandbox: chamado a cada operação (prazo e limite de nós). */
export type DslHooks = { tick?: () => void; mini?: (source: string) => Pattern };

let hooks: DslHooks = {};
export function setDslHooks(next: DslHooks) { hooks = next; }

export type PatternLike = Pattern | PatternBuilder | string | number | PatternLike[];
export type Transform = ((x: PatternBuilder) => PatternLike) | PatternLike;

const PRIVATE = Symbol('sarau.pattern');

/** Envoltório imutável de um nó, com os métodos encadeáveis. */
export class PatternBuilder {
  readonly [PRIVATE]: Pattern | null;
  /** Texto original quando veio de uma string (para `pure("…")`, `.inst("…")`, `.track("…")`). */
  readonly miniSource: string | undefined;
  private readonly miniError: unknown;
  constructor(ast: Pattern | null, miniSource?: string, miniError?: unknown) {
    this[PRIVATE] = ast;
    this.miniSource = miniSource;
    this.miniError = miniError;
  }
  /** A AST; se a string não era mini-notação válida, o erro aparece aqui (no primeiro uso). */
  get ast(): Pattern {
    const ast = this[PRIVATE];
    if (ast === null) throw this.miniError;
    return ast;
  }

  fast(factor: ParamLike) { return wrap({ type: 'fast', factor: toParam(factor), child: this.ast }); }
  slow(factor: ParamLike) { return wrap({ type: 'slow', factor: toParam(factor), child: this.ast }); }
  early(amount: ParamLike) { return wrap({ type: 'early', amount: toParam(amount), child: this.ast }); }
  late(amount: ParamLike) { return wrap({ type: 'late', amount: toParam(amount), child: this.ast }); }
  rev() { return wrap({ type: 'rev', child: this.ast }); }
  ply(n: ParamLike) { return wrap({ type: 'ply', n: toParam(n), child: this.ast }); }
  euclid(pulses: ParamLike, steps: ParamLike) { return this.euclidRot(pulses, steps, 0); }
  euclidRot(pulses: ParamLike, steps: ParamLike, rotation: ParamLike) {
    return wrap({ type: 'euclid', pulses: toParam(pulses), steps: toParam(steps), rotation: toParam(rotation), child: this.ast });
  }
  degradeBy(amount: ParamLike) { return wrap({ type: 'degradeBy', amount: toParam(amount), child: this.ast }); }
  degrade() { return this.degradeBy(0.5); }
  every(n: ParamLike, f: Transform) { return wrap({ type: 'every', n: toParam(n), transform: toFn(f), child: this.ast }); }
  off(amount: ParamLike, f: Transform) { return wrap({ type: 'off', amount: toParam(amount), transform: toFn(f), child: this.ast }); }
  struct(mask: PatternLike) { return wrap({ type: 'struct', mask: toPattern(mask), child: this.ast }); }
  control(name: string, value: ParamLike) {
    if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new TypeError('nome de controle inválido');
    return wrap({ type: 'control', name, value: toParam(value), child: this.ast });
  }
  s(v: ParamLike) { return this.control('s', v); }
  sound(v: ParamLike) { return this.control('s', v); }
  note(v: ParamLike) { return this.control('note', v); }
  n(v: ParamLike) { return this.control('n', v); }
  gain(v: ParamLike) { return this.control('gain', v); }
  pan(v: ParamLike) { return this.control('pan', v); }
  speed(v: ParamLike) { return this.control('speed', v); }
  begin(v: ParamLike) { return this.control('begin', v); }
  end(v: ParamLike) { return this.control('end', v); }
  cut(v: ParamLike) { return this.control('cut', v); }
  bank(v: ParamLike) { return this.control('bank', v); }
  lpf(v: ParamLike) { return this.control('lpf', v); }
  hpf(v: ParamLike) { return this.control('hpf', v); }
  room(v: ParamLike) { return this.control('room', v); }
  delay(v: ParamLike) { return this.control('delay', v); }
  pads(bank: number | PatternLike = 0) { return this.output({ kind: 'pads', bank: toBank(bank) }); }
  inst(id: PatternLike) { return this.output({ kind: 'inst', id: toWord(id, 'inst') }); }
  track(name: PatternLike) { return this.output({ kind: 'track', name: toWord(name, 'track') }); }
  private output(target: OutputTarget) { return wrap({ type: 'output', target, child: this.ast }); }
}

export type ParamLike = number | PatternLike;

function wrap(ast: Pattern): PatternBuilder {
  hooks.tick?.();
  return new PatternBuilder(ast);
}

function mini(source: string): Pattern {
  return hooks.mini ? hooks.mini(source) : parseMini(source);
}

/** Converte qualquer coisa aceita pela DSL num nó. */
export function toPattern(x: PatternLike): Pattern {
  hooks.tick?.();
  if (x instanceof PatternBuilder) return x.ast;
  if (typeof x === 'string') return mini(x);
  if (typeof x === 'number') {
    if (!Number.isFinite(x)) throw new TypeError('número inválido no padrão');
    return { type: 'atom', value: x };
  }
  if (Array.isArray(x)) return { type: 'seq', children: x.map(toPattern) };
  if (x && typeof x === 'object' && 'type' in x) return x;
  throw new TypeError('esperava um padrão, string de mini-notação ou número');
}

/** Parâmetro: número fica número; o resto vira padrão (argumentos com padrão, `fast("<2 3>")`). */
export function toParam(x: ParamLike): Param {
  if (typeof x === 'number') {
    if (!Number.isFinite(x)) throw new TypeError('número inválido no parâmetro');
    return x;
  }
  return toPattern(x);
}

function toFn(f: Transform): Pattern {
  if (typeof f === 'function') {
    const result = f(new PatternBuilder({ type: 'arg' }));
    return { type: 'fn', body: toPattern(result as PatternLike) };
  }
  return { type: 'fn', body: toPattern(f) };
}

function toWord(x: PatternLike, what: string): string {
  if (x instanceof PatternBuilder && x.miniSource !== undefined) return x.miniSource;
  if (x instanceof PatternBuilder && x.ast.type === 'atom') return String(x.ast.value);
  if (typeof x === 'string') return x;
  throw new TypeError(`.${what}() espera um nome entre aspas`);
}

function toBank(x: number | PatternLike): number {
  const value = typeof x === 'number' ? x : x instanceof PatternBuilder ? Number(x.miniSource ?? (x.ast.type === 'atom' ? x.ast.value : Number.NaN)) : Number.NaN;
  if (!Number.isInteger(value) || value < 0 || value > 7) throw new RangeError('.pads() espera um banco de 0 a 7');
  return value;
}

const source = (name: string) => (value: ParamLike) => wrap({ type: 'control', name, value: toParam(value) });
const list = (xs: PatternLike[]) => xs.map(toPattern);

/** Escopo da DSL exposto ao código do usuário (nada além disto, ver `sandbox.ts`). */
export function createDsl(state: { cps?: number; played: Pattern[] } = { played: [] }) {
  const dsl = {
    s: source('s'),
    sound: source('s'),
    note: source('note'),
    n: source('n'),
    gain: source('gain'),
    pan: source('pan'),
    speed: source('speed'),
    begin: source('begin'),
    end: source('end'),
    cut: source('cut'),
    bank: source('bank'),
    lpf: source('lpf'),
    hpf: source('hpf'),
    room: source('room'),
    delay: source('delay'),
    control: (name: string, value: ParamLike) => {
      if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new TypeError('nome de controle inválido');
      return wrap({ type: 'control', name, value: toParam(value) });
    },
    pure: (value: string | number | PatternBuilder) => {
      if (value instanceof PatternBuilder) {
        if (value.miniSource === undefined) throw new TypeError('pure() espera um texto ou número');
        return wrap({ type: 'atom', value: value.miniSource });
      }
      if (typeof value !== 'string' && !(typeof value === 'number' && Number.isFinite(value))) throw new TypeError('pure() espera um texto ou número');
      return wrap({ type: 'atom', value });
    },
    seq: (...xs: PatternLike[]) => wrap({ type: 'seq', children: list(xs) }),
    sequence: (...xs: PatternLike[]) => wrap({ type: 'seq', children: list(xs) }),
    fastcat: (...xs: PatternLike[]) => wrap({ type: 'seq', children: list(xs) }),
    stack: (...xs: PatternLike[]) => wrap({ type: 'stack', children: list(xs) }),
    cat: (...xs: PatternLike[]) => wrap({ type: 'slowcat', children: list(xs) }),
    slowcat: (...xs: PatternLike[]) => wrap({ type: 'slowcat', children: list(xs) }),
    timeCat: (...pairs: [number, PatternLike][]) => {
      if (!pairs.every(p => Array.isArray(p) && p.length === 2 && typeof p[0] === 'number')) throw new TypeError('timeCat espera pares [peso, padrão]');
      return wrap({ type: 'seq', children: pairs.map(p => toPattern(p[1])), weights: pairs.map(p => p[0]) });
    },
    silence: new PatternBuilder({ type: 'silence' }),
    mini: (src: string) => wrap(mini(src)),
    setcps: (cps: number) => { if (Number.isFinite(cps) && cps > 0) state.cps = cps; },
    setbpm: (bpm: number) => { if (Number.isFinite(bpm) && bpm > 0) state.cps = bpm / 60 / 4; },
    /** Registra um padrão para tocar (vários `play` viram camadas). */
    play: (p: PatternLike) => { const ast = toPattern(p); state.played.push(ast); return new PatternBuilder(ast); },
  };
  return dsl;
}

export type Dsl = ReturnType<typeof createDsl>;
export const DSL_NAMES = Object.keys(createDsl());
export const METHOD_NAMES = Object.getOwnPropertyNames(PatternBuilder.prototype).filter(n => n !== 'constructor' && n !== 'ast' && n !== 'output');

export function isBuilder(x: unknown): x is PatternBuilder {
  return x instanceof PatternBuilder;
}

export function asPattern(x: unknown): Pattern | null {
  if (x instanceof PatternBuilder) return x.ast;
  if (typeof x === 'string') return mini(x);
  if (x && typeof x === 'object' && 'type' in x && isPattern(x as Pattern)) return x as Pattern;
  return null;
}
