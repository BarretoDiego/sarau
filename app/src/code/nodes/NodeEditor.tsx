import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View, useColorScheme, type LayoutChangeEvent } from 'react-native';
import Animated, { useAnimatedStyle, useDerivedValue, useSharedValue, type SharedValue } from 'react-native-reanimated';
import { GestureDetector, usePanGesture, usePinchGesture, useSimultaneousGestures } from 'react-native-gesture-handler';
import { Canvas, CornerPathEffect, Path, Rect, Skia, usePathValue } from '@shopify/react-native-skia';
import { contrastRatio } from '../../vendor/vitrola/artwork-palette';
import { hapticLight, hapticSelection } from '../../vendor/vitrola/haptics';
import { usePalette } from '../../vendor/vitrola/primitives';
import { allInputs, CATEGORY, connect, frameFor, KIND_LABEL, NODE_HEADER as HEADER, NODE_PREVIEW as PREVIEW, NODE_W, nodeHeight, PARAMS, PORT_GAP, wireRoute, type Category, type Edge, type Graph, type GraphNode } from '../graph';
import type { Hap } from '../pattern-service';

/** Raio de captura ao soltar um fio, em pontos da TELA (22 = alvo de 44 dp em qualquer zoom). */
const DROP_RADIUS = 22;
const GRID = 40;
const MARGIN = 24;

const HUES: Record<Category, number> = { source: 168, transform: 262, combine: 36, control: 210, output: 330, code: 230 };

function hsl(h: number, s: number, l: number): string {
  const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
  const f = (n: number) => {
    const k = (n + h / 30) % 12;
    return Math.round((l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255).toString(16).padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

/** Cores opacas por categoria (como os pads), com tinta escolhida para contraste AA. */
export function categoryColors(category: Category, scheme: 'dark' | 'light') {
  const hue = HUES[category];
  const fill = scheme === 'dark' ? hsl(hue, 38, 24) : hsl(hue, 55, 86);
  const header = scheme === 'dark' ? hsl(hue, 52, 36) : hsl(hue, 60, 74);
  const accent = scheme === 'dark' ? hsl(hue, 75, 66) : hsl(hue, 70, 38);
  const best = (bg: string) => (contrastRatio('#FFFFFF', bg) >= contrastRatio('#14121F', bg) ? '#FFFFFF' : '#14121F');
  return { fill, header, accent, ink: best(fill), headerInk: best(header) };
}

export const inputPortPos = (node: GraphNode, index: number) => ({ x: node.x, y: node.y + HEADER + PREVIEW + 4 + index * PORT_GAP + PORT_GAP / 2 });
export const outputPortPos = (node: GraphNode) => ({ x: node.x + NODE_W, y: node.y + HEADER / 2 });

const PORT_LABEL: Record<string, string> = { child: 'entrada', mask: 'máscara', transform: 'transformação (x ⇒ …)', factor: 'fator', amount: 'quantidade', n: 'n', pulses: 'pulsos', steps: 'passos', rotation: 'rotação', value: 'valor' };
const portLabel = (port: string) => (port.startsWith('in') ? `camada ${Number(port.slice(2)) + 1}` : PORT_LABEL[port] ?? port);

function summary(node: GraphNode): string {
  const p = node.props;
  if (p.text !== undefined) return node.kind === 'source' ? `${p.name}("${p.text}")` : `"${p.text}"`;
  if (node.kind === 'control') return `.${p.name}(${p.params?.value ?? '…'})`;
  if (node.kind === 'output' && p.target) return p.target.kind === 'pads' ? `Pads · banco ${'ABCDEFGH'[p.target.bank]}` : p.target.kind === 'inst' ? `Instrumento · ${p.target.id}` : `Faixa · ${p.target.name}`;
  if (node.kind === 'atom') return JSON.stringify(p.value);
  const params = PARAMS[node.kind]?.map(d => `${d.label.toLowerCase()} ${p.params?.[d.key] ?? d.default}`).join(' · ');
  return params ?? '';
}

type Pending = { from: string; x: number; y: number } | null;

/**
 * Editor de nós: canvas com pan (um dedo no fundo) e zoom (pinça), nós opacos por categoria,
 * fios em Skia, arrastar da porta de saída até uma entrada para ligar (ou tocar saída e depois
 * entrada), toque longo numa entrada para desligar. Cada nó mostra a prévia de 2 ciclos com playhead.
 */
export const NodeEditor = memo(function NodeEditor({ graph, onChange, onLayoutChange, selectedId, onSelect, previews, playhead, errorNodeId, frame, onViewport, onViewCenter }: {
  graph: Graph;
  onChange: (graph: Graph) => void;
  onLayoutChange: (graph: Graph) => void;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  previews: Record<string, Hap[]>;
  playhead: SharedValue<number>;
  errorNodeId: string | null;
  frame: { nodeId: string | null };
  /** Tamanho do canvas (para escolher o layout que enquadra maior). */
  onViewport?: (size: { width: number; height: number }) => void;
  /** Centro visível em coordenadas do grafo, para pôr nós novos onde o usuário está olhando. */
  onViewCenter?: (center: { x: number; y: number }) => void;
}) {
  const theme = usePalette();
  const scheme = useColorScheme() === 'light' ? 'light' : 'dark';
  const tx = useSharedValue(0);
  const ty = useSharedValue(0);
  const scale = useSharedValue(1);
  const panStart = useRef({ x: 0, y: 0 });
  const zoomStart = useRef({ x: 0, y: 0, s: 1, focalX: 0, focalY: 0 });
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [pending, setPending] = useState<Pending>(null);
  const [tapFrom, setTapFrom] = useState<string | null>(null);
  const [connectionError, setConnectionError] = useState(false);
  const graphRef = useRef(graph);
  graphRef.current = graph;
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const reportCenter = useCallback(() => {
    const { width, height } = viewportRef.current;
    if (!width || !height) return;
    onViewCenter?.({ x: (width / 2 - tx.value) / scale.value, y: (height / 2 - ty.value) / scale.value });
  }, [onViewCenter, tx, ty, scale]);

  const pan = usePanGesture({
    runOnJS: true,
    minDistance: 6,
    maxPointers: 1,
    onBegin: () => { panStart.current = { x: tx.value, y: ty.value }; },
    onUpdate: e => { tx.value = panStart.current.x + e.translationX; ty.value = panStart.current.y + e.translationY; },
    onDeactivate: () => reportCenter(),
  });
  const pinch = usePinchGesture({
    runOnJS: true,
    onActivate: e => { zoomStart.current = { x: tx.value, y: ty.value, s: scale.value, focalX: e.focalX, focalY: e.focalY }; },
    onUpdate: e => {
      const initial = zoomStart.current;
      const next = Math.max(0.35, Math.min(2.2, initial.s * e.scale));
      tx.value = e.focalX - ((initial.focalX - initial.x) * next) / initial.s;
      ty.value = e.focalY - ((initial.focalY - initial.y) * next) / initial.s;
      scale.value = next;
    },
    onDeactivate: () => reportCenter(),
  });
  const canvasGesture = useSimultaneousGestures(pan, pinch);
  const contentStyle = useAnimatedStyle(() => ({ transform: [{ translateX: tx.value }, { translateY: ty.value }, { scale: scale.value }] }));

  useEffect(() => {
    setPending(null);
    setTapFrom(null);
    setConnectionError(false);
    if (!viewport.width || !viewport.height) return;
    const current = graphRef.current;
    const target = current.nodes.find(node => node.id === frame.nodeId);
    if (target) {
      scale.value = Math.max(0.75, Math.min(1, scale.value));
      tx.value = viewport.width / 2 - (target.x + NODE_W / 2) * scale.value;
      ty.value = viewport.height / 2 - (target.y + nodeHeight(target, current.edges) / 2) * scale.value;
      reportCenter();
      return;
    }
    // Enquadra o conteúdo (não a origem): ver `frameFor`.
    const camera = frameFor(current, viewport, MARGIN);
    scale.value = camera.scale;
    tx.value = camera.tx;
    ty.value = camera.ty;
    reportCenter();
  }, [frame, viewport, tx, ty, scale, reportCenter]);

  // Grade infinita: desenhada no espaço da tela a partir da câmera, cobre sempre a janela inteira.
  const gridPath = usePathValue(builder => {
    'worklet';
    const step = GRID * scale.value;
    if (step < 8 || !viewport.width) return;
    const ox = ((tx.value % step) + step) % step;
    const oy = ((ty.value % step) + step) % step;
    for (let x = ox; x <= viewport.width; x += step) { builder.moveTo(x, 0); builder.lineTo(x, viewport.height); }
    for (let y = oy; y <= viewport.height; y += step) { builder.moveTo(0, y); builder.lineTo(viewport.width, y); }
  });

  const bounds = useMemo(() => {
    let w = 800;
    let h = 600;
    for (const n of graph.nodes) {
      w = Math.max(w, n.x + NODE_W + 120);
      h = Math.max(h, n.y + nodeHeight(n, graph.edges) + 120);
    }
    return { w, h };
  }, [graph]);

  const wires = useMemo(() => {
    const byId = new Map(graph.nodes.map(n => [n.id, n]));
    return graph.edges.flatMap(e => {
      const from = byId.get(e.from);
      const to = byId.get(e.to);
      if (!from || !to) return [];
      const index = allInputs(to, graph.edges).indexOf(e.port);
      if (index < 0) return [];
      const a = outputPortPos(from);
      const b = inputPortPos(to, index);
      const path = Skia.PathBuilder.Make();
      const route = wireRoute(a, b, to.y, index);
      if (route.curve) {
        const dx = Math.max(40, Math.abs(b.x - a.x) / 2);
        path.moveTo(a.x, a.y).cubicTo(a.x + dx, a.y, b.x - dx, b.y, b.x, b.y);
      } else {
        path.moveTo(a.x, a.y);
        for (const point of route.points.slice(1)) path.lineTo(point.x, point.y);
      }
      const pattern = !PARAMS[to.kind]?.some(p => p.key === e.port);
      return [{ key: `${e.from}-${e.to}-${e.port}`, path: path.detach(), color: categoryColors(CATEGORY[from.kind], scheme).accent, pattern }];
    });
  }, [graph, scheme]);

  const pendingPath = useMemo(() => {
    if (!pending) return null;
    const from = graph.nodes.find(n => n.id === pending.from);
    if (!from) return null;
    const a = outputPortPos(from);
    const path = Skia.PathBuilder.Make();
    path.moveTo(a.x, a.y).cubicTo(a.x + 60, a.y, pending.x - 60, pending.y, pending.x, pending.y);
    return path.detach();
  }, [pending, graph.nodes]);

  const link = useCallback((from: string, to: string, port: string) => {
    const next = connect(graphRef.current, { from, to, port });
    const accepted = next !== graphRef.current;
    setConnectionError(!accepted);
    if (accepted) {
      hapticSelection();
      onChange(next);
    }
    return accepted;
  }, [onChange]);

  /** Solta o fio: procura a porta de entrada mais próxima. */
  const dropAt = useCallback((from: string, x: number, y: number) => {
    let best: { to: string; port: string; d: number } | null = null;
    // Raio fixo na tela: com o zoom afastado a captura cresce no grafo, mas sem passar da linha vizinha.
    const radius = Math.max(PORT_GAP / 2, DROP_RADIUS / scale.value);
    for (const node of graphRef.current.nodes) {
      allInputs(node, graphRef.current.edges).forEach((port, i) => {
        const p = inputPortPos(node, i);
        const d = Math.hypot(p.x - x, p.y - y);
        if (d < radius && (!best || d < best.d)) best = { to: node.id, port, d };
      });
    }
    const hit = best as { to: string; port: string; d: number } | null;
    if (hit) link(from, hit.to, hit.port);
  }, [link, scale]);

  const onTapPort = useCallback((node: GraphNode, port: string | null) => {
    if (port === null) {
      setConnectionError(false);
      setTapFrom(current => (current === node.id ? null : node.id));
      return;
    }
    if (tapFrom && link(tapFrom, node.id, port)) setTapFrom(null);
  }, [tapFrom, link]);

  const disconnect = useCallback((node: GraphNode, port: string) => {
    if (!graphRef.current.edges.some(edge => edge.to === node.id && edge.port === port)) return;
    hapticLight();
    onChange({ ...graphRef.current, edges: graphRef.current.edges.filter(e => !(e.to === node.id && e.port === port)) });
  }, [onChange]);

  const move = useCallback((id: string, dx: number, dy: number) => {
    const s = scale.value;
    onLayoutChange({ ...graphRef.current, nodes: graphRef.current.nodes.map(n => (n.id === id ? { ...n, x: Math.max(14, n.x + dx / s), y: Math.max(8, n.y + dy / s) } : n)) });
  }, [onLayoutChange, scale]);

  const grid = scheme === 'dark' ? '#252D3A' : '#E3E1EE';
  return (
    <GestureDetector gesture={canvasGesture}>
      <View
        style={[styles.canvas, { backgroundColor: scheme === 'dark' ? '#111720' : '#F4F3F8', borderColor: theme.border }]}
        onLayout={event => {
          const { width, height } = event.nativeEvent.layout;
          if (width > 0 && height > 0) {
            setViewport(current => current.width === width && current.height === height ? current : { width, height });
            onViewport?.({ width, height });
          }
        }}
      >
        <Canvas style={StyleSheet.absoluteFill} pointerEvents="none">
          <Path path={gridPath} style="stroke" strokeWidth={1} color={grid} />
        </Canvas>
        <Animated.View style={[{ width: bounds.w, height: bounds.h, transformOrigin: 'top left' }, contentStyle]}>
          <Canvas style={{ position: 'absolute', width: bounds.w, height: bounds.h }} pointerEvents="none">
            {wires.map(w => (
              <Path key={w.key} path={w.path} style="stroke" strokeWidth={w.pattern ? 3 : 2} color={w.color} opacity={w.pattern ? 0.95 : 0.7}>
                <CornerPathEffect r={10} />
              </Path>
            ))}
            {pendingPath ? <Path path={pendingPath} style="stroke" strokeWidth={3} color={theme.accent} /> : null}
          </Canvas>
          {graph.nodes.map(node => (
            <NodeView key={node.id} node={node} edges={graph.edges} root={node.id === graph.rootId} selected={node.id === selectedId} error={node.id === errorNodeId}
              connecting={tapFrom !== null} tapSource={tapFrom === node.id} haps={previews[node.id]} playhead={playhead} scheme={scheme}
              onSelect={onSelect} onMove={move} onTapPort={onTapPort} onDisconnect={disconnect}
              onDragWire={(x, y) => setPending({ from: node.id, x, y })}
              onDropWire={(x, y, canceled) => { setPending(null); if (!canceled) dropAt(node.id, x, y); }} scale={scale} />
          ))}
        </Animated.View>
        {tapFrom || connectionError ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Encerrar ligação entre nós"
            onPress={() => { setTapFrom(null); setConnectionError(false); }}
            style={[styles.hint, { backgroundColor: theme.surface, borderColor: connectionError ? theme.danger : theme.border }]}>
            <Text accessibilityLiveRegion="polite" style={{ color: connectionError ? theme.danger : theme.ink, fontWeight: '700', fontSize: 12 }}>
              {connectionError ? 'Essa ligação cria um ciclo' : 'Toque numa entrada para ligar'}
            </Text>
            <Text style={{ color: theme.muted, fontSize: 12 }}>Fechar</Text>
          </Pressable>
        ) : null}
      </View>
    </GestureDetector>
  );
});

const NodeView = memo(function NodeView({ node, edges, root, selected, error, connecting, tapSource, haps, playhead, scheme, scale, onSelect, onMove, onTapPort, onDisconnect, onDragWire, onDropWire }: {
  node: GraphNode; edges: Edge[]; root: boolean; selected: boolean; error: boolean; connecting: boolean; tapSource: boolean;
  haps?: Hap[]; playhead: SharedValue<number>; scheme: 'dark' | 'light'; scale: SharedValue<number>;
  onSelect: (id: string) => void; onMove: (id: string, dx: number, dy: number) => void;
  onTapPort: (node: GraphNode, port: string | null) => void; onDisconnect: (node: GraphNode, port: string) => void;
  onDragWire: (x: number, y: number) => void; onDropWire: (x: number, y: number, canceled: boolean) => void;
}) {
  const theme = usePalette();
  const c = categoryColors(CATEGORY[node.kind], scheme);
  const inputs = allInputs(node, edges);
  const last = useRef({ x: 0, y: 0 });
  const drag = usePanGesture({
    runOnJS: true,
    minDistance: 4,
    onBegin: () => { last.current = { x: 0, y: 0 }; onSelect(node.id); },
    onUpdate: e => {
      onMove(node.id, e.translationX - last.current.x, e.translationY - last.current.y);
      last.current = { x: e.translationX, y: e.translationY };
    },
  });
  const out = outputPortPos(node);
  const wire = usePanGesture({
    runOnJS: true,
    minDistance: 2,
    onUpdate: e => onDragWire(out.x + e.translationX / scale.value, out.y + e.translationY / scale.value),
    onDeactivate: e => onDropWire(out.x + e.translationX / scale.value, out.y + e.translationY / scale.value, e.canceled),
  });
  const height = nodeHeight(node, edges);
  const connected = (port: string) => edges.some(e => e.to === node.id && e.port === port);
  return (
    <View
      accessible={false}
      style={[styles.node, { left: node.x, top: node.y, width: NODE_W, height, backgroundColor: c.fill,
        borderColor: error ? theme.danger : selected ? c.accent : 'transparent', borderWidth: 2 }]}
    >
      <GestureDetector gesture={drag}>
        <Pressable accessibilityRole="button" accessibilityLabel={`${KIND_LABEL[node.kind]}: ${summary(node)}${root ? ', saída final' : ''}`} accessibilityState={{ selected }}
          onPress={() => onSelect(node.id)} style={[styles.header, { backgroundColor: c.header }]}>
          <Text style={[styles.title, { color: c.headerInk }]} numberOfLines={1}>{root ? '◉ ' : ''}{KIND_LABEL[node.kind]}</Text>
        </Pressable>
      </GestureDetector>
      <Text style={[styles.summary, { color: c.ink }]} numberOfLines={1}>{summary(node)}</Text>
      <Preview haps={haps} color={c.accent} playhead={playhead} />
      {inputs.map((port, i) => {
        const isParam = Boolean(PARAMS[node.kind]?.some(p => p.key === port));
        return (
          <Pressable key={port} accessibilityRole="button" accessibilityLabel={`Entrada ${portLabel(port)} de ${KIND_LABEL[node.kind]}${connected(port) ? ', ligada. Toque longo para desligar' : ''}`}
            onPress={() => onTapPort(node, port)} onLongPress={connected(port) ? () => onDisconnect(node, port) : undefined} hitSlop={{ left: 12 }}
            style={[styles.inPort, { top: HEADER + PREVIEW + 4 + i * PORT_GAP }]}>
            <View style={[styles.dot, { borderColor: c.accent, backgroundColor: connected(port) ? c.accent : connecting ? theme.surface : 'transparent', borderRadius: isParam ? 3 : 7 }]} />
            <Text style={[styles.portText, { color: c.ink }]} numberOfLines={1}>{portLabel(port)}</Text>
          </Pressable>
        );
      })}
      <GestureDetector gesture={wire}>
        <Pressable accessibilityRole="button" accessibilityLabel={`Saída de ${KIND_LABEL[node.kind]}`} accessibilityState={{ selected: tapSource }}
          accessibilityHint="Arraste até uma entrada ou toque e depois escolha uma entrada."
          onPress={() => onTapPort(node, null)} hitSlop={11} style={[styles.outPort, { top: HEADER / 2 - 11 }]}>
          <View style={[styles.outDot, { backgroundColor: tapSource ? theme.ink : c.accent, borderColor: c.headerInk }]} />
        </Pressable>
      </GestureDetector>
    </View>
  );
});

/** Prévia de 2 ciclos dos eventos do nó, com playhead (lido do relógio do serviço). */
const Preview = memo(function Preview({ haps, color, playhead }: { haps?: Hap[]; color: string; playhead: SharedValue<number> }) {
  const [w, setW] = useState(0);
  const x = useDerivedValue(() => ((playhead.value % 2) / 2) * w);
  const onLayout = (e: LayoutChangeEvent) => setW(e.nativeEvent.layout.width);
  return (
    <View style={styles.preview} onLayout={onLayout} accessible={false}>
      {w > 0 ? (
        <Canvas style={StyleSheet.absoluteFill}>
          {(haps ?? []).map((h, i) => (
            <Rect key={i} x={(h.begin / 2) * w + 0.5} y={3} width={Math.max(2, ((h.end - h.begin) / 2) * w - 1)} height={10} color={color} opacity={0.85} />
          ))}
          <Rect x={w / 2} y={0} width={1} height={16} color={color} opacity={0.35} />
          <Rect x={x} y={0} width={2} height={16} color="#FFFFFF" opacity={0.9} />
        </Canvas>
      ) : null}
    </View>
  );
});

const styles = StyleSheet.create({
  canvas: { flex: 1, overflow: 'hidden', borderRadius: 14, borderCurve: 'continuous', borderWidth: StyleSheet.hairlineWidth },
  node: { position: 'absolute', borderRadius: 12, borderCurve: 'continuous', overflow: 'visible' },
  header: { height: HEADER, borderTopLeftRadius: 12, borderTopRightRadius: 12, justifyContent: 'center', paddingHorizontal: 10 },
  title: { fontSize: 13, fontWeight: '900' },
  summary: { fontSize: 11, fontWeight: '700', paddingHorizontal: 10, marginTop: 2, height: 14 },
  preview: { height: 16, marginHorizontal: 10, marginTop: 2, borderRadius: 3, overflow: 'hidden', backgroundColor: 'rgba(0,0,0,0.18)' },
  inPort: { position: 'absolute', left: -7, height: PORT_GAP, flexDirection: 'row', alignItems: 'center', gap: 6, right: 8 },
  dot: { width: 14, height: 14, borderWidth: 2 },
  portText: { fontSize: 11, fontWeight: '600', flexShrink: 1 },
  outPort: { position: 'absolute', right: -11, width: 22, height: 22, alignItems: 'center', justifyContent: 'center' },
  outDot: { width: 16, height: 16, borderRadius: 8, borderWidth: 2 },
  hint: { position: 'absolute', top: 8, alignSelf: 'center', minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 12,
    paddingHorizontal: 12, paddingVertical: 6, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth },
});
