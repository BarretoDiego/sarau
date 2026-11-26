/**
 * AST do padrão do Modo Código — espelho EXATO do JSON do `ssa-pattern` (Rust, serde):
 * `apps/sarau/engine/crates/ssa-pattern/src/ast.rs` e `value.rs`.
 *
 * Regras do serde que este arquivo segue:
 * - nó = objeto com `type` em camelCase; campos em camelCase; `id` opcional (omitido quando ausente);
 * - `Param` sem tag: número OU nó;
 * - `Scalar` sem tag: número OU string;
 * - `OutputTarget` com tag `kind`: `{kind:"pads",bank}`, `{kind:"inst",id}`, `{kind:"track",name}`;
 * - `euclid.rotation` é SEMPRE serializado (tem `#[serde(default)]`, sem `skip`);
 * - `atom.span`, `seq.weights`, `slowcat.weights`, `degradeBy.seed` e `control.child` são omitidos quando ausentes.
 * Documento salvo: `{ "schema": 1, "root": <nó> }`.
 */

export const SCHEMA_VERSION = 1;

export type Scalar = number | string;
export type Span = { start: number; end: number };
export type Param = number | Pattern;

export type OutputTarget =
  | { kind: 'pads'; bank: number }
  | { kind: 'inst'; id: string }
  | { kind: 'track'; name: string };

type Id = { id?: string };

export type Pattern =
  | ({ type: 'silence' } & Id)
  | ({ type: 'atom'; value: Scalar; span?: Span } & Id)
  | ({ type: 'seq'; children: Pattern[]; weights?: number[] } & Id)
  | ({ type: 'stack'; children: Pattern[] } & Id)
  | ({ type: 'slowcat'; children: Pattern[]; weights?: number[] } & Id)
  | ({ type: 'fast'; factor: Param; child: Pattern } & Id)
  | ({ type: 'slow'; factor: Param; child: Pattern } & Id)
  | ({ type: 'early'; amount: Param; child: Pattern } & Id)
  | ({ type: 'late'; amount: Param; child: Pattern } & Id)
  | ({ type: 'rev'; child: Pattern } & Id)
  | ({ type: 'ply'; n: Param; child: Pattern } & Id)
  | ({ type: 'euclid'; pulses: Param; steps: Param; rotation: Param; child: Pattern } & Id)
  | ({ type: 'degradeBy'; amount: Param; seed?: number; child: Pattern } & Id)
  | ({ type: 'every'; n: Param; transform: Pattern; child: Pattern } & Id)
  | ({ type: 'off'; amount: Param; transform: Pattern; child: Pattern } & Id)
  | ({ type: 'struct'; mask: Pattern; child: Pattern } & Id)
  | ({ type: 'control'; name: string; value: Param; child?: Pattern } & Id)
  | ({ type: 'output'; target: OutputTarget; child: Pattern } & Id)
  | ({ type: 'fn'; body: Pattern } & Id)
  | ({ type: 'arg' } & Id);

export type PatternType = Pattern['type'];
export type Of<T extends PatternType> = Extract<Pattern, { type: T }>;
export type Document = { schema: number; root: Pattern };

export const PATTERN_TYPES: readonly PatternType[] = [
  'silence', 'atom', 'seq', 'stack', 'slowcat', 'fast', 'slow', 'early', 'late', 'rev', 'ply', 'euclid',
  'degradeBy', 'every', 'off', 'struct', 'control', 'output', 'fn', 'arg',
];

export const isPattern = (p: Param): p is Pattern => typeof p === 'object' && p !== null;

export function toDocument(root: Pattern): Document {
  return { schema: SCHEMA_VERSION, root };
}

export function toJson(root: Pattern): string {
  return JSON.stringify(toDocument(root));
}

export function fromJson(json: string): Pattern {
  const doc = JSON.parse(json) as Partial<Document>;
  if (doc.schema !== SCHEMA_VERSION) throw new Error(`esquema de padrão ${String(doc.schema)} não suportado (esperado ${SCHEMA_VERSION})`);
  if (!doc.root || typeof doc.root !== 'object' || !PATTERN_TYPES.includes((doc.root as Pattern).type)) throw new Error('documento de padrão inválido');
  return doc.root as Pattern;
}

/** Visita os sub-padrões diretos (filhos, transformações, máscaras e parâmetros-padrão), na ordem do Rust. */
export function childPatterns(p: Pattern): Pattern[] {
  const out: Pattern[] = [];
  const param = (x: Param) => { if (isPattern(x)) out.push(x); };
  switch (p.type) {
    case 'silence': case 'atom': case 'arg': break;
    case 'seq': case 'stack': case 'slowcat': out.push(...p.children); break;
    case 'fast': case 'slow': param(p.factor); out.push(p.child); break;
    case 'early': case 'late': case 'degradeBy': param(p.amount); out.push(p.child); break;
    case 'rev': case 'output': out.push(p.child); break;
    case 'ply': param(p.n); out.push(p.child); break;
    case 'euclid': param(p.pulses); param(p.steps); param(p.rotation); out.push(p.child); break;
    case 'every': param(p.n); out.push(p.transform, p.child); break;
    case 'off': param(p.amount); out.push(p.transform, p.child); break;
    case 'struct': out.push(p.mask, p.child); break;
    case 'control': param(p.value); if (p.child) out.push(p.child); break;
    case 'fn': out.push(p.body); break;
  }
  return out;
}

/** Copia profunda aplicando `f` a cada nó (de baixo para cima). */
export function mapPattern(p: Pattern, f: (node: Pattern) => Pattern): Pattern {
  const m = (x: Pattern) => mapPattern(x, f);
  const mp = (x: Param): Param => (isPattern(x) ? m(x) : x);
  let next: Pattern;
  switch (p.type) {
    case 'silence': case 'arg': next = { ...p }; break;
    case 'atom': next = { ...p, ...(p.span ? { span: { ...p.span } } : {}) }; break;
    case 'seq': case 'slowcat': next = { ...p, children: p.children.map(m), ...(p.weights ? { weights: [...p.weights] } : {}) }; break;
    case 'stack': next = { ...p, children: p.children.map(m) }; break;
    case 'fast': case 'slow': next = { ...p, factor: mp(p.factor), child: m(p.child) }; break;
    case 'early': case 'late': next = { ...p, amount: mp(p.amount), child: m(p.child) }; break;
    case 'degradeBy': next = { ...p, amount: mp(p.amount), child: m(p.child) }; break;
    case 'rev': next = { ...p, child: m(p.child) }; break;
    case 'output': next = { ...p, target: { ...p.target }, child: m(p.child) }; break;
    case 'ply': next = { ...p, n: mp(p.n), child: m(p.child) }; break;
    case 'euclid': next = { ...p, pulses: mp(p.pulses), steps: mp(p.steps), rotation: mp(p.rotation), child: m(p.child) }; break;
    case 'every': next = { ...p, n: mp(p.n), transform: m(p.transform), child: m(p.child) }; break;
    case 'off': next = { ...p, amount: mp(p.amount), transform: m(p.transform), child: m(p.child) }; break;
    case 'struct': next = { ...p, mask: m(p.mask), child: m(p.child) }; break;
    case 'control': next = { ...p, value: mp(p.value), ...(p.child ? { child: m(p.child) } : {}) }; break;
    case 'fn': next = { ...p, body: m(p.body) }; break;
  }
  return f(next);
}

/** Sem spans (comparação estrutural, como `without_spans` do Rust). */
export const withoutSpans = (p: Pattern) => mapPattern(p, n => {
  if (n.type === 'atom' && n.span) { const { span: _s, ...rest } = n; return rest; }
  return n;
});

/**
 * Forma normal para comparar ida e volta código ⇄ nós: sem spans, sem ids e sem sementes de `?`
 * (ids e sementes manuais não são representáveis em código — ver `print.rs`).
 */
export const normalize = (p: Pattern) => mapPattern(p, n => {
  const { id: _id, ...rest } = n as Pattern & { id?: string; span?: Span; seed?: number };
  delete (rest as { span?: Span }).span;
  if (rest.type === 'degradeBy') delete (rest as { seed?: number }).seed;
  return rest as Pattern;
});

/** Igualdade estrutural (ordem de campos irrelevante; `-0` = `0` como no JSON). */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return Number.isNaN(a) && Number.isNaN(b as number);
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a as object).filter(k => (a as Record<string, unknown>)[k] !== undefined);
  const kb = Object.keys(b as object).filter(k => (b as Record<string, unknown>)[k] !== undefined);
  if (ka.length !== kb.length) return false;
  return ka.every(k => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** Contagem de nós (para limites de segurança do sandbox e para testes). */
export function countNodes(p: Pattern): number {
  return 1 + childPatterns(p).reduce((sum, c) => sum + countNodes(c), 0);
}
