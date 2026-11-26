import { deepEqual, isPattern, normalize, type OutputTarget, type Param, type Pattern, type Scalar } from './ast.ts';
import { isMini, parseMini, printMini } from './mini.ts';

/**
 * AST ⇄ grafo do editor de nós (codigo.md §4).
 *
 * - Um nó do grafo por nó da AST, exceto: subárvores que cabem em mini-notação viram UM nó
 *   "Sequência" (`mini`) com o texto, e fontes `s("…")`/`note("…")` viram um nó "Fonte" (`source`).
 * - `fn`/`arg`: a porta `transform` de "A cada N"/"Desloca" recebe uma cadeia que começa num nó
 *   "Entrada" (`arg`); o `fn` fica implícito na porta.
 * - Parâmetros: número = propriedade do nó; padrão = fio ligado na porta de mesmo nome.
 * - Nós → AST é exato (a menos de ids/spans/sementes de `?`, que o código não representa).
 */

export type NodeKind =
  | 'source' | 'mini' | 'silence' | 'atom' | 'seq' | 'stack' | 'slowcat'
  | 'fast' | 'slow' | 'early' | 'late' | 'rev' | 'ply' | 'euclid' | 'degradeBy'
  | 'every' | 'off' | 'struct' | 'control' | 'output' | 'arg';

export type Category = 'source' | 'transform' | 'combine' | 'control' | 'output' | 'code';

export type NodeProps = {
  text?: string;
  name?: string;
  value?: Scalar;
  weights?: number[];
  target?: OutputTarget;
  seed?: number;
  /** Parâmetros numéricos (`factor`, `amount`, `n`, `pulses`, `steps`, `rotation`, `value`). */
  params?: Record<string, number>;
};

export type GraphNode = { id: string; kind: NodeKind; x: number; y: number; props: NodeProps };
/** `to` recebe o padrão de `from` na porta `port` (`child`, `mask`, `transform`, `in0`…, ou um parâmetro). */
export type Edge = { from: string; to: string; port: string };
export type Graph = { nodes: GraphNode[]; edges: Edge[]; rootId: string | null };

export const CATEGORY: Record<NodeKind, Category> = {
  source: 'source', mini: 'source', silence: 'source', atom: 'source', arg: 'source',
  seq: 'combine', stack: 'combine', slowcat: 'combine',
  fast: 'transform', slow: 'transform', early: 'transform', late: 'transform', rev: 'transform', ply: 'transform',
  euclid: 'transform', degradeBy: 'transform', every: 'transform', off: 'transform', struct: 'transform',
  control: 'control', output: 'output',
};

export const KIND_LABEL: Record<NodeKind, string> = {
  source: 'Fonte', mini: 'Sequência', silence: 'Silêncio', atom: 'Valor', arg: 'Entrada (x)',
  seq: 'Sequência de padrões', stack: 'Camadas', slowcat: 'Alternar',
  fast: 'Rápido', slow: 'Lento', early: 'Adianta', late: 'Atrasa', rev: 'Inverter', ply: 'Ply',
  euclid: 'Euclidiano', degradeBy: 'Degradar', every: 'A cada N', off: 'Desloca (off)', struct: 'Estrutura',
  control: 'Controle', output: 'Saída',
};

/** Parâmetros numéricos de cada tipo, com padrão e faixa sugerida para o arraste fino. */
export const PARAMS: Partial<Record<NodeKind, { key: string; label: string; default: number; min: number; max: number; step: number }[]>> = {
  fast: [{ key: 'factor', label: 'Fator', default: 2, min: 0.125, max: 16, step: 0.25 }],
  slow: [{ key: 'factor', label: 'Fator', default: 2, min: 0.125, max: 16, step: 0.25 }],
  early: [{ key: 'amount', label: 'Ciclos', default: 0.25, min: -4, max: 4, step: 0.0625 }],
  late: [{ key: 'amount', label: 'Ciclos', default: 0.25, min: -4, max: 4, step: 0.0625 }],
  ply: [{ key: 'n', label: 'Vezes', default: 2, min: 1, max: 8, step: 1 }],
  euclid: [
    { key: 'pulses', label: 'Pulsos', default: 3, min: -16, max: 16, step: 1 },
    { key: 'steps', label: 'Passos', default: 8, min: 1, max: 32, step: 1 },
    { key: 'rotation', label: 'Rotação', default: 0, min: -16, max: 16, step: 1 },
  ],
  degradeBy: [{ key: 'amount', label: 'Chance de cair', default: 0.5, min: 0, max: 1, step: 0.05 }],
  every: [{ key: 'n', label: 'A cada', default: 4, min: 1, max: 16, step: 1 }],
  off: [{ key: 'amount', label: 'Atraso', default: 0.125, min: -1, max: 1, step: 0.0625 }],
  control: [{ key: 'value', label: 'Valor', default: 1, min: -10, max: 20000, step: 0.05 }],
};

/** Portas de entrada de padrão (além das portas de parâmetro), na ordem de exibição. */
export function inputPorts(node: GraphNode, edges: Edge[]): string[] {
  switch (node.kind) {
    case 'seq': case 'stack': case 'slowcat': {
      const used = edges.filter(e => e.to === node.id && /^in\d+$/.test(e.port)).map(e => Number(e.port.slice(2)));
      const count = Math.max(2, used.length ? Math.max(...used) + 2 : 2);
      return Array.from({ length: count }, (_, i) => `in${i}`);
    }
    case 'fast': case 'slow': case 'early': case 'late': case 'rev': case 'ply': case 'euclid': case 'degradeBy': case 'output':
      return ['child'];
    case 'every': case 'off': return ['child', 'transform'];
    case 'struct': return ['child', 'mask'];
    case 'control': return ['child'];
    default: return [];
  }
}

const PARAM_FIELDS: Partial<Record<Pattern['type'], string[]>> = {
  fast: ['factor'], slow: ['factor'], early: ['amount'], late: ['amount'], ply: ['n'],
  euclid: ['pulses', 'steps', 'rotation'], degradeBy: ['amount'], every: ['n'], off: ['amount'], control: ['value'],
};

/** Mini-notação que volta exatamente para a mesma subárvore (normalizada). */
function miniText(p: Pattern): string | null {
  if (p.type === 'arg' || !isMini(p)) return null;
  const text = printMini(p);
  if (text === null) return null;
  try {
    return deepEqual(normalize(parseMini(text)), normalize(p)) ? text : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ AST → grafo

export function astToGraph(root: Pattern, newId: () => string = counterIds(), mode: LayoutMode = 'flow'): Graph {
  const nodes: GraphNode[] = [];
  const edges: Edge[] = [];
  const used = new Set<string>();
  const add = (kind: NodeKind, props: NodeProps, astId?: string): GraphNode => {
    let id = astId && !used.has(astId) ? astId : newId();
    while (used.has(id)) id = newId();
    used.add(id);
    const node = { id, kind, x: 0, y: 0, props };
    nodes.push(node);
    return node;
  };
  const params = (p: Pattern, node: GraphNode) => {
    for (const field of PARAM_FIELDS[p.type] ?? []) {
      const value = (p as unknown as Record<string, Param>)[field];
      if (isPattern(value)) edges.push({ from: visit(value).id, to: node.id, port: field });
      else (node.props.params ??= {})[field] = value;
    }
  };
  const visit = (p: Pattern): GraphNode => {
    const text = miniText(p);
    if (text !== null && p.type !== 'silence') return add('mini', { text }, p.id);
    switch (p.type) {
      case 'control': {
        if (!p.child && isPattern(p.value)) {
          const valueText = miniText(p.value);
          if (valueText !== null) return add('source', { name: p.name, text: valueText }, p.id);
        }
        const node = add('control', { name: p.name }, p.id);
        params(p, node);
        if (p.child) edges.push({ from: visit(p.child).id, to: node.id, port: 'child' });
        return node;
      }
      case 'silence': return add('silence', {}, p.id);
      case 'atom': return add('atom', { value: p.value }, p.id);
      case 'arg': return add('arg', {}, p.id);
      case 'seq': case 'stack': case 'slowcat': {
        const node = add(p.type, p.type !== 'stack' && p.weights ? { weights: [...p.weights] } : {}, p.id);
        p.children.forEach((c, i) => edges.push({ from: visit(c).id, to: node.id, port: `in${i}` }));
        return node;
      }
      case 'fn': return visit(p.body);
      case 'output': {
        const node = add('output', { target: { ...p.target } }, p.id);
        edges.push({ from: visit(p.child).id, to: node.id, port: 'child' });
        return node;
      }
      default: {
        const node = add(p.type, p.type === 'degradeBy' && p.seed !== undefined ? { seed: p.seed } : {}, p.id);
        params(p, node);
        if (p.type === 'every' || p.type === 'off') {
          const body = p.transform.type === 'fn' ? p.transform.body : p.transform;
          edges.push({ from: visit(body).id, to: node.id, port: 'transform' });
        }
        if (p.type === 'struct') edges.push({ from: visit(p.mask).id, to: node.id, port: 'mask' });
        edges.push({ from: visit(p.child).id, to: node.id, port: 'child' });
        return node;
      }
    }
  };
  const rootNode = visit(root);
  const graph = { nodes, edges, rootId: rootNode.id };
  autoLayout(graph, mode);
  return graph;
}

export function counterIds(prefix = 'n') {
  let i = 0;
  return () => `${prefix}${++i}`;
}

// ------------------------------------------------------------------ grafo → AST

export class GraphError extends Error {
  readonly nodeId: string;
  constructor(message: string, nodeId: string) {
    super(message);
    this.nodeId = nodeId;
  }
}

/** Raiz: a escolhida, senão o único nó sem saída (preferindo uma Saída). */
export function findRoot(graph: Graph): string | null {
  if (graph.rootId && graph.nodes.some(n => n.id === graph.rootId)) return graph.rootId;
  const sinks = graph.nodes.filter(n => n.kind !== 'arg' && !graph.edges.some(e => e.from === n.id));
  return (sinks.find(n => n.kind === 'output') ?? sinks[0])?.id ?? null;
}

export function graphToAst(graph: Graph, options: { keepIds?: boolean } = {}): Pattern {
  const byId = new Map(graph.nodes.map(n => [n.id, n]));
  const rootId = findRoot(graph);
  if (!rootId) return { type: 'silence' };
  const visiting = new Set<string>();
  const input = (node: GraphNode, port: string): GraphNode | null => {
    const edge = graph.edges.find(e => e.to === node.id && e.port === port);
    return edge ? byId.get(edge.from) ?? null : null;
  };
  const withId = (p: Pattern, node: GraphNode): Pattern => (options.keepIds ? { ...p, id: node.id } as Pattern : p);
  const build = (node: GraphNode): Pattern => {
    if (visiting.has(node.id)) throw new GraphError('ciclo no grafo', node.id);
    visiting.add(node.id);
    try {
      return withId(buildInner(node), node);
    } finally {
      visiting.delete(node.id);
    }
  };
  const child = (node: GraphNode, port = 'child'): Pattern => {
    const from = input(node, port);
    return from ? build(from) : { type: 'silence' };
  };
  const param = (node: GraphNode, key: string): Param => {
    const from = input(node, key);
    if (from) return build(from);
    const value = node.props.params?.[key];
    if (value !== undefined) return value;
    return PARAMS[node.kind]?.find(p => p.key === key)?.default ?? 0;
  };
  const mini = (node: GraphNode, text: string): Pattern => {
    try {
      return parseMini(text);
    } catch (e) {
      throw new GraphError(e instanceof Error ? e.message : 'mini-notação inválida', node.id);
    }
  };
  const buildInner = (node: GraphNode): Pattern => {
    switch (node.kind) {
      case 'mini': return mini(node, node.props.text ?? '');
      case 'source': return { type: 'control', name: node.props.name ?? 's', value: mini(node, node.props.text ?? '') };
      case 'silence': return { type: 'silence' };
      case 'atom': return { type: 'atom', value: node.props.value ?? 0 };
      case 'arg': return { type: 'arg' };
      case 'seq': case 'stack': case 'slowcat': {
        const children = graph.edges
          .filter(e => e.to === node.id && /^in\d+$/.test(e.port))
          .sort((a, b) => Number(a.port.slice(2)) - Number(b.port.slice(2)))
          .map(e => byId.get(e.from))
          .filter((n): n is GraphNode => Boolean(n))
          .map(build);
        if (node.kind === 'stack') return { type: 'stack', children };
        const weights = node.props.weights && node.props.weights.length === children.length ? [...node.props.weights] : undefined;
        return weights ? { type: node.kind, children, weights } : { type: node.kind, children };
      }
      case 'fast': case 'slow': return { type: node.kind, factor: param(node, 'factor'), child: child(node) };
      case 'early': case 'late': return { type: node.kind, amount: param(node, 'amount'), child: child(node) };
      case 'rev': return { type: 'rev', child: child(node) };
      case 'ply': return { type: 'ply', n: param(node, 'n'), child: child(node) };
      case 'euclid': return { type: 'euclid', pulses: param(node, 'pulses'), steps: param(node, 'steps'), rotation: param(node, 'rotation'), child: child(node) };
      case 'degradeBy': {
        const p: Pattern = { type: 'degradeBy', amount: param(node, 'amount'), child: child(node) };
        return node.props.seed !== undefined ? { ...p, seed: node.props.seed } : p;
      }
      case 'every': return { type: 'every', n: param(node, 'n'), transform: { type: 'fn', body: child(node, 'transform') }, child: child(node) };
      case 'off': return { type: 'off', amount: param(node, 'amount'), transform: { type: 'fn', body: child(node, 'transform') }, child: child(node) };
      case 'struct': return { type: 'struct', mask: child(node, 'mask'), child: child(node) };
      case 'control': {
        const from = input(node, 'child');
        const base = { type: 'control' as const, name: node.props.name ?? 'gain', value: param(node, 'value') };
        return from ? { ...base, child: build(from) } : base;
      }
      case 'output': return { type: 'output', target: node.props.target ? { ...node.props.target } : { kind: 'pads', bank: 0 }, child: child(node) };
    }
  };
  return build(byId.get(rootId)!);
}

/**
 * Sub-grafos que não chegam à raiz (ex.: um nó "Lento" recém-adicionado e ainda solto).
 * Devolve a AST de cada ponta solta para o código guardá-la como comentário em vez de perdê-la.
 */
export function detachedPatterns(graph: Graph): Pattern[] {
  const rootId = findRoot(graph);
  const reached = new Set<string>();
  const stack = rootId ? [rootId] : [];
  while (stack.length) {
    const id = stack.pop()!;
    if (reached.has(id)) continue;
    reached.add(id);
    for (const e of graph.edges) if (e.to === id) stack.push(e.from);
  }
  const out: Pattern[] = [];
  for (const node of graph.nodes) {
    if (reached.has(node.id) || node.kind === 'arg') continue;
    if (graph.edges.some(e => e.from === node.id)) continue;
    try {
      out.push(graphToAst({ ...graph, rootId: node.id }));
    } catch { /* ciclo ou mini inválida: fica só no grafo */ }
  }
  return out;
}

// ------------------------------------------------------------------ layout

export const NODE_W = 168;
export const NODE_HEADER = 44;
export const NODE_PREVIEW = 22;
/** Altura de cada linha de porta: 44 = alvo de toque mínimo com o zoom em 100 %. */
export const PORT_GAP = 44;
const NODE_TAIL = 10;

/** Named pattern inputs plus parameters that can receive another pattern. */
export function allInputs(node: GraphNode, edges: Edge[]): string[] {
  return [...inputPorts(node, edges), ...(PARAMS[node.kind]?.map(p => p.key) ?? [])];
}

export function nodeHeight(node: GraphNode, edges: Edge[]): number {
  return NODE_HEADER + NODE_PREVIEW + allInputs(node, edges).length * PORT_GAP + NODE_TAIL;
}
export const NODE_H = 92;
const COL = 220;
const ROW = 120;

/**
 * `flow`: árvore da esquerda (fontes) para a direita (saída), boa para telas largas.
 * `outline`: um nó por faixa, filhos antes do pai e recuo pela profundidade (como o código
 * indentado), boa para telas em retrato. `arrangeFor` escolhe a que enquadra maior.
 */
export type LayoutMode = 'flow' | 'outline';
export const OUTLINE_INDENT = 40;
const GAP = 24;

export function autoLayout(graph: Graph, mode: LayoutMode = 'flow') {
  if (mode === 'outline') outlineLayout(graph);
  else flowLayout(graph);
}

/** Caixa que contém todos os nós (coordenadas do canvas). */
export function graphBounds(graph: Graph) {
  if (!graph.nodes.length) return { x: 0, y: 0, width: 0, height: 0 };
  let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
  for (const n of graph.nodes) {
    x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y);
    x1 = Math.max(x1, n.x + NODE_W); y1 = Math.max(y1, n.y + nodeHeight(n, graph.edges));
  }
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** Escala que enquadra o grafo inteiro numa janela (com margem), sem limites. */
function rawFit(graph: Graph, viewport: { width: number; height: number }, margin = GAP) {
  const b = graphBounds(graph);
  if (!b.width || !viewport.width || !viewport.height) return { both: 1, width: 1, height: 1 };
  const width = (viewport.width - 2 * margin) / b.width;
  const height = (viewport.height - 2 * margin) / b.height;
  return { both: Math.min(width, height), width, height };
}

/** Escala que enquadra o grafo inteiro numa janela (com margem), limitada a [0,35; 1]. */
export function fitScale(graph: Graph, viewport: { width: number; height: number }, margin = GAP) {
  return Math.max(MIN_ZOOM, Math.min(1, rawFit(graph, viewport, margin).both));
}

export const MIN_ZOOM = 0.35;
/** Abaixo disso os títulos dos nós ficam ilegíveis num celular. */
export const READABLE_ZOOM = 0.6;

/**
 * Câmera inicial (achado #21/K3): enquadra o grafo inteiro quando isso deixa os nós legíveis;
 * senão preenche a janela pelo eixo que cabe (largura em retrato) e começa do início do outro
 * eixo, para o usuário arrastar. Devolve escala e deslocamento da tela.
 */
export function frameFor(graph: Graph, viewport: { width: number; height: number }, margin = GAP) {
  const b = graphBounds(graph);
  const fit = rawFit(graph, viewport, margin);
  let scale = Math.max(MIN_ZOOM, Math.min(1, fit.both));
  if (fit.both < READABLE_ZOOM) scale = Math.max(scale, Math.min(1, Math.max(fit.width, fit.height)));
  const place = (size: number, start: number, room: number) =>
    (size * scale <= room - 2 * margin ? (room - size * scale) / 2 : margin) - start * scale;
  return { scale, tx: place(b.width, b.x, viewport.width), ty: place(b.height, b.y, viewport.height) };
}

/** Cópia organizada no modo que deixa o grafo maior na janela (retrato costuma dar `outline`). */
export function arrangeFor(graph: Graph, viewport: { width: number; height: number }): Graph {
  const candidates = (['flow', 'outline'] as const).map(mode => {
    const next = { ...graph, nodes: graph.nodes.map(node => ({ ...node })) };
    autoLayout(next, mode);
    const fit = rawFit(next, viewport);
    // Enquadrar tudo vale mais; empatado nisso, vale o eixo que preenche a janela.
    return { next, score: Math.min(1, fit.both) * 4 + Math.min(1, Math.max(fit.width, fit.height)) };
  });
  return candidates[1].score > candidates[0].score + 0.02 ? candidates[1].next : candidates[0].next;
}

function incomingSorted(graph: Graph, id: string) {
  return graph.edges.filter(e => e.to === id).sort((a, b) => portRank(a.port) - portRank(b.port));
}

function outlineLayout(graph: Graph) {
  const rootId = findRoot(graph);
  const depth = new Map<string, number>();
  const order: string[] = [];
  const walk = (id: string, d: number) => {
    if (depth.has(id)) return;
    depth.set(id, d);
    for (const e of incomingSorted(graph, id)) walk(e.from, d + 1);
    order.push(id);
  };
  if (rootId) walk(rootId, 0);
  for (const node of graph.nodes) if (!depth.has(node.id) && !graph.edges.some(e => e.from === node.id)) walk(node.id, 0);
  for (const node of graph.nodes) if (!depth.has(node.id)) walk(node.id, 0);
  const maxDepth = Math.max(0, ...depth.values());
  const byId = new Map(graph.nodes.map(n => [n.id, n]));
  let y = GAP;
  for (const id of order) {
    const node = byId.get(id)!;
    node.x = GAP + (maxDepth - depth.get(id)!) * OUTLINE_INDENT;
    node.y = y;
    y += nodeHeight(node, graph.edges) + GAP;
  }
}

function flowLayout(graph: Graph) {
  const rootId = findRoot(graph);
  if (!rootId) return;
  const depth = new Map<string, number>();
  const order: string[] = [];
  const walk = (id: string, d: number) => {
    if ((depth.get(id) ?? -1) >= d) return;
    depth.set(id, d);
    const incoming = incomingSorted(graph, id);
    if (incoming.length === 0 && !order.includes(id)) order.push(id);
    for (const e of incoming) walk(e.from, d + 1);
  };
  walk(rootId, 0);
  const maxDepth = Math.max(0, ...depth.values());
  // y: folhas em ordem; nós internos na média dos filhos.
  const y = new Map<string, number>();
  order.forEach((id, i) => y.set(id, i * ROW));
  const place = (id: string): number => {
    if (y.has(id)) return y.get(id)!;
    const kids = graph.edges.filter(e => e.to === id).map(e => place(e.from));
    const value = kids.length ? kids.reduce((a, b) => a + b, 0) / kids.length : 0;
    y.set(id, value);
    return value;
  };
  for (const node of graph.nodes) {
    if (!depth.has(node.id)) continue;
    node.x = (maxDepth - depth.get(node.id)!) * COL + GAP;
    node.y = place(node.id) + GAP;
  }
  const columns = new Map<number, GraphNode[]>();
  for (const node of graph.nodes) {
    if (!depth.has(node.id)) continue;
    const column = columns.get(node.x) ?? [];
    column.push(node);
    columns.set(node.x, column);
  }
  let loose = GAP;
  for (const column of columns.values()) {
    let floor = GAP;
    for (const node of column.sort((a, b) => a.y - b.y)) {
      node.y = Math.max(node.y, floor);
      floor = node.y + nodeHeight(node, graph.edges) + GAP;
    }
    loose = Math.max(loose, floor);
  }
  for (const node of graph.nodes) {
    if (depth.has(node.id)) continue;
    node.x = GAP;
    node.y = loose;
    loose += nodeHeight(node, graph.edges) + GAP;
  }
}

/**
 * Pontos de um fio entre a saída `a` e a entrada `b` (nó de destino começa em `targetTop`).
 * Fio para a frente (`b` à direita): curva única (`curve: true`). Fio para trás (layout
 * `outline`, ou nó arrastado): contorna pela direita da origem, passa acima do destino e entra
 * pela esquerda, com um pequeno desvio por porta para fios vizinhos não se sobreporem.
 */
export function wireRoute(a: { x: number; y: number }, b: { x: number; y: number }, targetTop: number, lane = 0):
  { curve: true; points: [{ x: number; y: number }, { x: number; y: number }] } | { curve: false; points: { x: number; y: number }[] } {
  if (b.x >= a.x + 32) return { curve: true, points: [a, b] };
  const offset = (lane % 4) * 5;
  const right = a.x + 12 + offset;
  const left = b.x - 12 - offset;
  const above = targetTop - 8 - (lane % 4) * 3;
  return { curve: false, points: [a, { x: right, y: a.y }, { x: right, y: above }, { x: left, y: above }, { x: left, y: b.y }, b] };
}

function portRank(port: string): number {
  if (port.startsWith('in')) return Number(port.slice(2));
  return ({ child: 0, mask: 1, transform: 2 } as Record<string, number>)[port] ?? 3;
}

// ------------------------------------------------------------------ edição

export function newNode(kind: NodeKind, id: string, x: number, y: number): GraphNode {
  const props: NodeProps = {};
  if (kind === 'source') Object.assign(props, { name: 's', text: 'bd sd' });
  if (kind === 'mini') props.text = 'bd*2 [~ sd]';
  if (kind === 'control') Object.assign(props, { name: 'gain', params: { value: 0.8 } });
  if (kind === 'output') props.target = { kind: 'pads', bank: 0 };
  if (kind === 'atom') props.value = 'bd';
  for (const p of PARAMS[kind] ?? []) (props.params ??= {})[p.key] = p.default;
  return { id, kind, x, y, props };
}

/** Liga `from` em `to.port` (substitui o fio anterior da porta); recusa ciclos. */
export function connect(graph: Graph, edge: Edge): Graph {
  if (edge.from === edge.to || reaches(graph, edge.to, edge.from)) return graph;
  const edges = graph.edges.filter(e => !(e.to === edge.to && e.port === edge.port));
  edges.push(edge);
  return { ...graph, edges };
}

function reaches(graph: Graph, from: string, target: string): boolean {
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === target) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const e of graph.edges) if (e.from === id) stack.push(e.to);
  }
  return false;
}

export function removeNode(graph: Graph, id: string): Graph {
  return { nodes: graph.nodes.filter(n => n.id !== id), edges: graph.edges.filter(e => e.from !== id && e.to !== id), rootId: graph.rootId === id ? null : graph.rootId };
}

export function updateNode(graph: Graph, id: string, patch: Partial<GraphNode> & { props?: NodeProps }): Graph {
  return { ...graph, nodes: graph.nodes.map(n => (n.id === id ? { ...n, ...patch, props: patch.props ?? n.props } : n)) };
}
