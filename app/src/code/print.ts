import { isPattern, type Param, type Pattern } from './ast.ts';
import { isMini, printMini, rustFloat } from './mini.ts';

/**
 * AST → código estilo Strudel, espelho de `ssa-pattern/src/print.rs` (`print_code`):
 * subárvores expressáveis em mini-notação viram string entre aspas; o resto vira chamadas e
 * cadeia de métodos; transformações viram arrow functions (`x => x.rev()`). Ids de nó e sementes
 * de `?` definidas à mão não são representáveis em código.
 */
export function printCode(p: Pattern): string {
  return code(p, 0);
}

const NAMES = ['x', 'y', 'z', 'w'];
const variable = (depth: number) => NAMES[Math.max(0, depth - 1)] ?? `x${depth}`;
/** `serde_json::to_string(&str)`. */
const quote = (s: string) => JSON.stringify(s);
/** `serde_json` de um `Scalar` (número não finito vira `null`, números inteiros saem com `.0`). */
const jsonScalar = (v: number | string) => (typeof v === 'string' ? JSON.stringify(v) : Number.isFinite(v) ? (Number.isInteger(v) ? `${rustFloat(v)}.0` : rustFloat(v)) : 'null');

const arg = (p: Param, depth: number) => (isPattern(p) ? code(p, depth) : rustFloat(p));

function transform(t: Pattern, depth: number): string {
  return t.type === 'fn' ? `${variable(depth + 1)} => ${code(t.body, depth + 1)}` : `_ => ${code(t, depth)}`;
}

const list = (children: Pattern[], depth: number) => children.map(c => code(c, depth)).join(', ');
const weighted = (children: Pattern[], weights: number[], depth: number) =>
  children.map((c, i) => `[${rustFloat(weights[i] ?? 1)}, ${code(c, depth)}]`).join(', ');

function code(p: Pattern, depth: number): string {
  if (p.type !== 'arg' && isMini(p)) {
    const m = printMini(p);
    if (m !== null) return quote(m);
  }
  switch (p.type) {
    case 'silence': return 'silence';
    case 'atom': return `pure(${jsonScalar(p.value)})`;
    case 'seq': return p.weights ? `timeCat(${weighted(p.children, p.weights, depth)})` : `seq(${list(p.children, depth)})`;
    case 'stack': return `stack(${list(p.children, depth)})`;
    case 'slowcat': {
      if (!p.weights) return `cat(${list(p.children, depth)})`;
      const total = p.weights.filter(w => w > 0).reduce((a, b) => a + b, 0);
      return `timeCat(${weighted(p.children, p.weights, depth)}).slow(${rustFloat(total)})`;
    }
    case 'fast': return `${code(p.child, depth)}.fast(${arg(p.factor, depth)})`;
    case 'slow': return `${code(p.child, depth)}.slow(${arg(p.factor, depth)})`;
    case 'early': return `${code(p.child, depth)}.early(${arg(p.amount, depth)})`;
    case 'late': return `${code(p.child, depth)}.late(${arg(p.amount, depth)})`;
    case 'rev': return `${code(p.child, depth)}.rev()`;
    case 'ply': return `${code(p.child, depth)}.ply(${arg(p.n, depth)})`;
    case 'euclid':
      return typeof p.rotation === 'number' && p.rotation === 0
        ? `${code(p.child, depth)}.euclid(${arg(p.pulses, depth)}, ${arg(p.steps, depth)})`
        : `${code(p.child, depth)}.euclidRot(${arg(p.pulses, depth)}, ${arg(p.steps, depth)}, ${arg(p.rotation, depth)})`;
    case 'degradeBy': return `${code(p.child, depth)}.degradeBy(${arg(p.amount, depth)})`;
    case 'every': return `${code(p.child, depth)}.every(${arg(p.n, depth)}, ${transform(p.transform, depth)})`;
    case 'off': return `${code(p.child, depth)}.off(${arg(p.amount, depth)}, ${transform(p.transform, depth)})`;
    case 'struct': return `${code(p.child, depth)}.struct(${code(p.mask, depth)})`;
    case 'control': return p.child ? `${code(p.child, depth)}.${p.name}(${arg(p.value, depth)})` : `${p.name}(${arg(p.value, depth)})`;
    case 'output':
      switch (p.target.kind) {
        case 'pads': return `${code(p.child, depth)}.pads(${p.target.bank})`;
        case 'inst': return `${code(p.child, depth)}.inst(${quote(p.target.id)})`;
        case 'track': return `${code(p.child, depth)}.track(${quote(p.target.name)})`;
      }
      break;
    case 'fn': return transform(p, depth);
    case 'arg': return variable(depth);
  }
  return 'silence';
}
