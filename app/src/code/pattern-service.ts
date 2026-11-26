import { isPattern, type Pattern, type Scalar } from './ast.ts';

/**
 * Fronteira do serviço de padrões (consulta de eventos + agendamento no motor).
 *
 * A implementação real é o `ssa-pattern` (Rust) exposto pelo módulo nativo via `ssa-ffi`: tempo
 * racional exato, todas as transformações e agendamento por frame (`send_at`). Este arquivo traz só
 * a interface e um serviço de DEMONSTRAÇÃO.
 */

/** Evento (hap) com início/fim do evento inteiro, em ciclos. */
export type Hap = { begin: number; end: number; value: Record<string, Scalar> };
export type Quantize = 'now' | 'cycle' | 'bar';

export interface PatternService {
  readonly kind: 'native' | 'demo';
  /** Eventos cujo início cai em `[beginCycle, endCycle)`. */
  query(ast: Pattern, beginCycle: number, endCycle: number): Promise<Hap[]>;
  /** Troca o padrão na fronteira escolhida. `restart` inicia um slot parado no ciclo zero. */
  schedule(ast: Pattern, quantize: Quantize, restart?: boolean): boolean;
  stop(): void;
  setCps(cps: number): void;
  /** Ciclo atual do relógio (para o playhead), ou null parado. */
  currentCycle(): number | null;
}

// ---------------------------------------------------------------- avaliador DEMO

/**
 * ⚠️ SOMENTE DEMONSTRAÇÃO. Avaliador mínimo em TS para a prévia de timeline e para o motor demo.
 * Suporta só `atom`, `silence`, `seq` (com pesos), `stack`, `slowcat`, `fast`/`slow` com fator
 * numérico, e repassa `control`/`output` como rótulos. Qualquer outro nó devolve os eventos do
 * filho SEM a transformação e marca `approximate`. NÃO é a semântica do Tidal/Strudel: a fonte de
 * verdade é o `ssa-pattern`.
 */
export function demoQuery(p: Pattern, begin: number, end: number): { haps: Hap[]; approximate: boolean } {
  const flags = { approximate: false };
  const haps = query(p, begin, end, flags).filter(h => h.begin >= begin - 1e-9 && h.begin < end - 1e-9);
  haps.sort((a, b) => a.begin - b.begin);
  return { haps, approximate: flags.approximate };
}

type Flags = { approximate: boolean };

function query(p: Pattern, begin: number, end: number, flags: Flags): Hap[] {
  if (end <= begin) return [];
  switch (p.type) {
    case 'silence': return [];
    case 'atom': {
      const out: Hap[] = [];
      for (let c = Math.floor(begin); c < end; c++) out.push({ begin: c, end: c + 1, value: { value: p.value } });
      return out;
    }
    case 'stack': return p.children.flatMap(c => query(c, begin, end, flags));
    case 'seq': {
      if (p.children.length === 0) return [];
      const weights = p.weights ?? p.children.map(() => 1);
      const total = weights.reduce((a, b) => a + Math.max(0, b), 0) || 1;
      const out: Hap[] = [];
      for (let c = Math.floor(begin); c < end; c++) {
        let offset = 0;
        p.children.forEach((child, i) => {
          const len = Math.max(0, weights[i] ?? 1) / total;
          const s = c + offset;
          offset += len;
          if (len <= 0) return;
          const lb = Math.max(begin, s);
          const le = Math.min(end, s + len);
          if (le <= lb) return;
          const local = query(child, c + (lb - s) / len, c + (le - s) / len, flags);
          for (const h of local) out.push({ ...h, begin: s + (h.begin - c) * len, end: s + (h.end - c) * len });
        });
      }
      return out;
    }
    case 'slowcat': {
      const n = p.children.length;
      if (n === 0) return [];
      const out: Hap[] = [];
      for (let c = Math.floor(begin); c < end; c++) {
        const k = ((c % n) + n) % n;
        const childCycle = Math.floor(c / n);
        const shift = c - childCycle;
        const local = query(p.children[k], Math.max(begin, c) - shift, Math.min(end, c + 1) - shift, flags);
        for (const h of local) out.push({ ...h, begin: h.begin + shift, end: h.end + shift });
      }
      return out;
    }
    case 'fast': case 'slow': {
      if (isPattern(p.factor)) { flags.approximate = true; return query(p.child, begin, end, flags); }
      const f = p.type === 'fast' ? p.factor : 1 / p.factor;
      if (!(f > 0)) return [];
      return query(p.child, begin * f, end * f, flags).map(h => ({ ...h, begin: h.begin / f, end: h.end / f }));
    }
    case 'control': {
      if (!p.child) {
        if (!isPattern(p.value)) return query({ type: 'atom', value: p.value }, begin, end, flags).map(h => ({ ...h, value: { [p.name]: p.value as number } }));
        return query(p.value, begin, end, flags).map(h => ({ ...h, value: controlValue(p.name, h.value.value) }));
      }
      const base = query(p.child, begin, end, flags);
      if (isPattern(p.value)) {
        flags.approximate = true;
        return base;
      }
      return base.map(h => ({ ...h, value: { ...h.value, [p.name]: p.value as number } }));
    }
    case 'output': {
      const out = p.target.kind === 'pads' ? { out: 'pads', outId: p.target.bank } : p.target.kind === 'inst' ? { out: 'inst', outId: p.target.id } : { out: 'track', outId: p.target.name };
      return query(p.child, begin, end, flags).map(h => ({ ...h, value: { ...h.value, ...out } }));
    }
    default: {
      flags.approximate = true;
      const child = 'child' in p && p.child ? p.child : 'body' in p ? p.body : null;
      return child ? query(child, begin, end, flags) : [];
    }
  }
}

function controlValue(name: string, v: Scalar | undefined): Record<string, Scalar> {
  if (v === undefined) return {};
  if (name === 's' && typeof v === 'string' && v.includes(':')) {
    const [s, n] = v.split(':');
    return Number.isFinite(Number(n)) ? { s, n: Number(n) } : { s: v };
  }
  return { [name]: v };
}

/** Pad do demo para um evento: banco da saída (ou 0) e pad pelo nome do som. */
export function demoPadFor(h: Hap): { bank: number; pad: number; velocity: number } {
  const bank = h.value.out === 'pads' && typeof h.value.outId === 'number' ? h.value.outId : 0;
  const name = String(h.value.s ?? h.value.note ?? h.value.n ?? h.value.value ?? '');
  const KNOWN: Record<string, number> = { bd: 0, sd: 1, hh: 2, oh: 3, cp: 4, rim: 5, lt: 6, ht: 7 };
  let pad = KNOWN[name];
  if (pad === undefined) {
    let hash = 0;
    for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    pad = hash % 16;
  }
  const gain = typeof h.value.gain === 'number' ? h.value.gain : 1;
  return { bank: Math.max(0, Math.min(7, bank)), pad, velocity: Math.max(1, Math.min(127, Math.round(100 * gain))) };
}

export type PadTrigger = (bank: number, pad: number, velocity: number) => void;

/**
 * ⚠️ SOMENTE DEMONSTRAÇÃO: agenda com `setInterval` (jitter de dezenas de ms) e dispara
 * `triggerPad` no motor. O serviço nativo agenda por frame no motor (critério de ≤ 1 ms).
 */
export class DemoPatternService implements PatternService {
  readonly kind = 'demo' as const;
  private cps = 0.5;
  private current: Pattern | null = null;
  private pending: { ast: Pattern; at: number } | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private startedAt = 0;
  private scheduledUntil = 0;
  private generation = 0;
  private readonly trigger: PadTrigger;
  private readonly now: () => number;

  private readonly defer: (fn: () => void, ms: number) => void;

  constructor(trigger: PadTrigger, now: () => number = () => Date.now(), defer: (fn: () => void, ms: number) => void = (fn, ms) => { setTimeout(fn, ms); }) {
    this.trigger = trigger;
    this.now = now;
    this.defer = defer;
  }

  async query(ast: Pattern, beginCycle: number, endCycle: number): Promise<Hap[]> {
    return demoQuery(ast, beginCycle, endCycle).haps;
  }

  setCps(cps: number) {
    if (!(cps > 0)) return;
    const cycle = this.currentCycle();
    this.cps = cps;
    if (cycle !== null) this.startedAt = this.now() - (cycle / cps) * 1000;
  }

  currentCycle(): number | null {
    return this.timer ? ((this.now() - this.startedAt) / 1000) * this.cps : null;
  }

  schedule(ast: Pattern, quantize: Quantize) {
    if (!this.timer) {
      this.current = ast;
      this.startedAt = this.now();
      this.scheduledUntil = 0;
      this.timer = setInterval(() => this.tick(), 25);
      return true;
    }
    const cycle = this.currentCycle() ?? 0;
    const at = quantize === 'now' ? cycle : quantize === 'bar' ? Math.ceil(cycle / 4) * 4 : Math.ceil(cycle);
    this.pending = { ast, at };
    return true;
  }

  stop() {
    this.generation++;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.current = null;
    this.pending = null;
  }

  /** Dispara os eventos que entram nos próximos ~100 ms (exposto para testes). */
  tick(): void {
    const cycle = this.currentCycle();
    if (cycle === null || !this.current) return;
    const horizon = cycle + 0.1 * this.cps;
    const from = Math.max(this.scheduledUntil, cycle);
    if (this.pending && this.pending.at <= horizon) {
      this.fire(this.current, from, Math.max(from, this.pending.at));
      this.current = this.pending.ast;
      this.scheduledUntil = Math.max(from, this.pending.at);
      this.pending = null;
      return this.tick();
    }
    this.fire(this.current, from, horizon);
    this.scheduledUntil = horizon;
  }

  private fire(ast: Pattern, from: number, to: number) {
    if (to <= from) return;
    const generation = this.generation;
    for (const h of demoQuery(ast, from, to).haps) {
      const { bank, pad, velocity } = demoPadFor(h);
      const delay = Math.max(0, ((h.begin - (this.currentCycle() ?? h.begin)) / this.cps) * 1000);
      if (delay < 5) this.trigger(bank, pad, velocity);
      else this.defer(() => {
        if (generation === this.generation) this.trigger(bank, pad, velocity);
      }, delay);
    }
  }
}
