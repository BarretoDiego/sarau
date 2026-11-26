import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deepEqual, normalize, type Param, type Pattern } from './ast.ts';
import { createDsl } from './dsl.ts';
import { arrangeFor, frameFor, READABLE_ZOOM, astToGraph, autoLayout, connect, detachedPatterns, fitScale, graphBounds, graphToAst, NODE_W, newNode, nodeHeight, OUTLINE_INDENT, PORT_GAP, wireRoute, type Graph } from './graph.ts';
import { flatDoc, formatCode, toDoc } from './format.ts';
import { printCode } from './print.ts';
import { evaluate } from './sandbox.ts';

/** PRNG determinístico para os testes de propriedade. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = ['bd', 'sd', 'hh', 'cp', 'c3', 'e3', 'bd:3', 'acervo:kit-808', 'x'];
const CONTROLS = ['gain', 'pan', 'speed', 'lpf', 'room', 'cut', 'bank', 'begin', 'end', 'hpf'];

/** ASTs aleatórias no espaço que o código consegue representar (ver print.rs e codigo.md §2). */
function randomAst(r: () => number, depth: number, inFn: number): Pattern {
  const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)];
  const num = () => pick([0.25, 0.5, 1, 2, 3, 1.5, 4, -1]);
  const child = () => randomAst(r, depth - 1, inFn);
  const param = (): Param => (r() < 0.75 || depth <= 0 ? num() : { type: 'slowcat', children: [{ type: 'atom', value: 2 }, { type: 'atom', value: 3 }] });
  const many = () => Array.from({ length: 2 + Math.floor(r() * 2) }, child);
  if (depth <= 0) {
    const leaf = r();
    if (inFn > 0 && leaf < 0.35) return { type: 'arg' };
    if (leaf < 0.5) return { type: 'atom', value: pick(WORDS) };
    if (leaf < 0.6) return { type: 'silence' };
    if (leaf < 0.7) return { type: 'atom', value: pick(['bd sd', 'two words']) };
    return { type: 'control', name: 's', value: { type: 'seq', children: [{ type: 'atom', value: pick(WORDS) }, { type: 'atom', value: pick(WORDS) }] } };
  }
  const fn = (): Pattern => ({ type: 'fn', body: randomAst(r, depth - 1, inFn + 1) });
  switch (Math.floor(r() * 17)) {
    case 0: { const children = many(); return r() < 0.3 ? { type: 'seq', children, weights: children.map((_, i) => (i === 0 ? 2 : 1)) } : { type: 'seq', children }; }
    case 1: return { type: 'stack', children: many() };
    case 2: return { type: 'slowcat', children: many() };
    case 3: return { type: 'fast', factor: param(), child: child() };
    case 4: return { type: 'slow', factor: param(), child: child() };
    case 5: return { type: r() < 0.5 ? 'early' : 'late', amount: pick([0.25, 0.125, 0.5]), child: child() } as Pattern;
    case 6: return { type: 'rev', child: child() };
    case 7: return { type: 'ply', n: pick([2, 3]), child: child() };
    case 8: return { type: 'euclid', pulses: pick([3, 5]), steps: 8, rotation: pick([0, 2]), child: child() };
    case 9: return { type: 'degradeBy', amount: pick([0.3, 0.5]), child: child() };
    case 10: return { type: 'every', n: pick([2, 4]), transform: fn(), child: child() };
    case 11: return { type: 'off', amount: 0.125, transform: fn(), child: child() };
    case 12: return { type: 'struct', mask: { type: 'seq', children: [{ type: 'atom', value: 't' }, { type: 'silence' }, { type: 'atom', value: 't' }] }, child: child() };
    case 13: return { type: 'control', name: pick(CONTROLS), value: r() < 0.7 ? num() : { type: 'slowcat', children: [{ type: 'atom', value: 0.8 }, { type: 'atom', value: 1 }] }, child: child() };
    case 14: return { type: 'control', name: pick(['s', 'note', 'n']), value: child() };
    case 15: return { type: 'output', target: pick([{ kind: 'pads', bank: 1 }, { kind: 'inst', id: 'violao' }, { kind: 'track', name: 'Beat 1' }]) as Pattern & never, child: child() };
    default: return { type: 'fast', factor: 2, child: child() };
  }
}

test('AST → graph → AST is exact (ids aside) on 400 random ASTs', () => {
  const r = rng(42);
  for (let i = 0; i < 400; i++) {
    const ast = randomAst(r, 1 + Math.floor(r() * 4), 0);
    const back = graphToAst(astToGraph(ast));
    assert.ok(deepEqual(normalize(back), normalize(ast)), `#${i}\n${JSON.stringify(ast)}\n${JSON.stringify(back)}`);
  }
});

test('nodes → AST → code → AST is identical on 400 random ASTs (property, codigo.md §6.4)', () => {
  const r = rng(7);
  for (let i = 0; i < 400; i++) {
    const ast = graphToAst(astToGraph(randomAst(r, 1 + Math.floor(r() * 4), 0)));
    const code = printCode(ast);
    const result = evaluate(code, { timeoutMs: 2000 });
    assert.ok(result.ok, `#${i} ${code}: ${result.ok ? '' : result.error.message}`);
    if (result.ok) assert.ok(deepEqual(normalize(result.pattern), normalize(ast)), `#${i} ${code}\n${JSON.stringify(normalize(result.pattern))}\n${JSON.stringify(normalize(ast))}`);
  }
});

test('mini-expressible subtrees collapse into one Sequência node; sources into Fonte', () => {
  const { s, stack } = createDsl();
  const g = astToGraph(stack(s('bd*2 [~ sd]').gain(0.8), s('hh*8').every(4, x => x.fast(2))).pads(0).ast);
  const kinds = g.nodes.map(n => n.kind).sort();
  assert.deepEqual(kinds, ['control', 'every', 'fast', 'arg', 'output', 'source', 'source', 'stack'].sort());
  const src = g.nodes.find(n => n.kind === 'source' && n.props.text === 'bd*2 [~ sd]');
  assert.ok(src);
  assert.ok(g.nodes.every(n => Number.isFinite(n.x) && Number.isFinite(n.y)));
  const out = g.nodes.find(n => n.kind === 'output')!;
  assert.ok(g.nodes.every(n => n.x <= out.x), 'output is the rightmost column');
});

test('editing the graph: new nodes, connect (no cycles), unconnected ports become silence/defaults', () => {
  let g: Graph = { nodes: [newNode('source', 'a', 0, 0), newNode('fast', 'b', 200, 0), newNode('output', 'c', 400, 0)], edges: [], rootId: 'c' };
  g = connect(g, { from: 'a', to: 'b', port: 'child' });
  g = connect(g, { from: 'b', to: 'c', port: 'child' });
  const before = g;
  g = connect(g, { from: 'c', to: 'a', port: 'child' });
  assert.equal(g, before, 'cycle refused');
  assert.equal(printCode(graphToAst(g)), 's("bd sd").fast(2).pads(0)');
  const lonely: Graph = { nodes: [newNode('rev', 'r', 0, 0)], edges: [], rootId: null };
  assert.deepEqual(graphToAst(lonely), { type: 'rev', child: { type: 'silence' } });
});

test('organizing tall nodes keeps the controls in each column clear of the next node', () => {
  const graph: Graph = {
    nodes: [
      newNode('every', 'unused', 0, 0),
      newNode('euclid', 'a', 0, 0),
      newNode('euclid', 'b', 0, 0),
      newNode('stack', 'root', 0, 0),
    ],
    edges: [{ from: 'a', to: 'root', port: 'in0' }, { from: 'b', to: 'root', port: 'in1' }],
    rootId: 'root',
  };
  autoLayout(graph);
  const [loose, first, second] = graph.nodes;
  assert.equal(first.x, second.x);
  assert.ok(second.y >= first.y + nodeHeight(first, graph.edges));
  assert.ok(loose.y >= second.y + nodeHeight(second, graph.edges));
});

test('pretty-printed code (#18) evaluates back to the same AST and flat layout equals printCode, on 400 random ASTs', () => {
  const r = rng(99);
  for (let i = 0; i < 400; i++) {
    const ast = graphToAst(astToGraph(randomAst(r, 1 + Math.floor(r() * 4), 0)));
    assert.equal(flatDoc(toDoc(ast)), printCode(ast), `#${i}`);
    const code = formatCode(ast, 24 + Math.floor(r() * 50));
    const result = evaluate(code, { timeoutMs: 2000 });
    assert.ok(result.ok, `#${i} ${code}: ${result.ok ? '' : result.error.message}`);
    if (result.ok) assert.ok(deepEqual(normalize(result.pattern), normalize(ast)), `#${i}\n${code}`);
  }
});

const overlap = (graph: Graph) => graph.nodes.some((a, i) => graph.nodes.some((b, j) => j > i
  && a.x < b.x + NODE_W && b.x < a.x + NODE_W
  && a.y < b.y + nodeHeight(b, graph.edges) && b.y < a.y + nodeHeight(a, graph.edges)));

test('outline layout: one band per node, children before the parent, stepped by depth, no overlaps', () => {
  const { s, stack } = createDsl();
  const graph = astToGraph(stack(s('bd(3,8)'), s('sd(2,8,2)'), s('hh*4').every(4, x => x.fast(2))).pads(0).ast, undefined, 'outline');
  assert.ok(!overlap(graph));
  const root = graph.nodes.find(n => n.id === graph.rootId)!;
  assert.ok(graph.nodes.every(n => n.y <= root.y), 'output is the last band');
  for (const e of graph.edges) {
    const from = graph.nodes.find(n => n.id === e.from)!;
    const to = graph.nodes.find(n => n.id === e.to)!;
    assert.ok(from.y < to.y, 'inputs come above the node they feed');
    assert.ok(to.x >= from.x + OUTLINE_INDENT - 0.001, 'sources sit to the left, the output furthest right (reads left to right)');
  }
});

test('arrangeFor (#21/K3) picks the layout that fills the viewport: outline in portrait, flow in landscape', () => {
  const { s, stack } = createDsl();
  const graph = astToGraph(stack(s('bd(3,8)'), s('sd(2,8,2)'), s('hh*4').every(4, x => x.fast(2))).pads(0).ast);
  const portrait = { width: 380, height: 640 };
  const landscape = { width: 1100, height: 420 };
  const tall = arrangeFor(graph, portrait);
  const wide = arrangeFor(graph, landscape);
  assert.ok(fitScale(tall, portrait) > fitScale(graph, portrait), `portrait ${fitScale(tall, portrait)} vs flow ${fitScale(graph, portrait)}`);
  assert.ok(graphBounds(tall).height > graphBounds(tall).width);
  assert.ok(graphBounds(wide).width > graphBounds(wide).height);
  assert.ok(!overlap(tall) && !overlap(wide));
  // arrangeFor never mutates the input graph
  assert.deepEqual(graph.nodes.map(n => [n.x, n.y]), astToGraph(stack(s('bd(3,8)'), s('sd(2,8,2)'), s('hh*4').every(4, x => x.fast(2))).pads(0).ast).nodes.map(n => [n.x, n.y]));
});

test('ports are 44-point rows and wires route around nodes when the target is to the left', () => {
  assert.ok(PORT_GAP >= 44);
  assert.deepEqual(wireRoute({ x: 100, y: 10 }, { x: 300, y: 50 }, 20), { curve: true, points: [{ x: 100, y: 10 }, { x: 300, y: 50 }] });
  const back = wireRoute({ x: 300, y: 30 }, { x: 100, y: 300 }, 240, 1);
  assert.equal(back.curve, false);
  const pts = back.points;
  assert.ok(pts[1].x > 300, 'leaves to the right of the source');
  assert.ok(pts[2].y < 240 && pts[3].y < 240, 'crosses above the target node');
  assert.ok(pts[4].x < 100, 'enters the target from its left');
  assert.deepEqual(pts.at(-1), { x: 100, y: 300 });
});

test('detached sub-graphs (#18) come back as patterns instead of disappearing', () => {
  const { s } = createDsl();
  const graph = astToGraph(s('bd sd').pads(0).ast);
  const slow = newNode('slow', 'lonely', 0, 0);
  const withLonely: Graph = { ...graph, nodes: [...graph.nodes, slow] };
  const detached = detachedPatterns(withLonely);
  assert.equal(detached.length, 1);
  assert.equal(printCode(detached[0]), '"~/2"');
  assert.deepEqual(detachedPatterns(graph), []);
  // an unused "Entrada (x)" alone is not worth a comment
  assert.deepEqual(detachedPatterns({ ...graph, nodes: [...graph.nodes, newNode('arg', 'x', 0, 0)] }), []);
});

test('initial camera (#21/K3): whole graph when legible, otherwise fill the width and start at the top', () => {
  const { s, stack } = createDsl();
  const small = astToGraph(s('bd sd').fast(2).pads(0).ast);
  const vp = { width: 380, height: 640 };
  const camera = frameFor(arrangeFor(small, vp), vp);
  const b = graphBounds(arrangeFor(small, vp));
  // the whole graph is visible and centered
  assert.ok(camera.tx + b.x * camera.scale >= 0 && camera.tx + (b.x + b.width) * camera.scale <= vp.width + 0.001);
  assert.ok(camera.ty + b.y * camera.scale >= 0 && camera.ty + (b.y + b.height) * camera.scale <= vp.height + 0.001);
  const big = arrangeFor(astToGraph(stack(s('bd*2 [~ bd] ~ bd').gain(1), s('~ sd ~ sd').gain(0.9), s('hh*8').gain('<0.6 0.8>').degradeBy(0.1)).pads(0).ast), vp);
  const bigCamera = frameFor(big, vp);
  const bb = graphBounds(big);
  assert.ok(bigCamera.scale >= READABLE_ZOOM, `legible zoom ${bigCamera.scale}`);
  assert.ok(bb.width * bigCamera.scale <= vp.width, 'fits the width');
  assert.ok(bb.width * bigCamera.scale >= vp.width * 0.8, 'fills the width');
  assert.ok(Math.abs(bigCamera.ty + bb.y * bigCamera.scale - 24) < 0.001, 'starts at the top');
});
