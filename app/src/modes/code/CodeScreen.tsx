import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Keyboard, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useSharedValue } from 'react-native-reanimated';
import type { Pattern } from '../../code/ast';
import { CodeEditor } from '../../code/editor/CodeEditor';
import { arrangeFor, astToGraph, CATEGORY, counterIds, detachedPatterns, GraphError, graphToAst, KIND_LABEL, newNode, NODE_W, nodeHeight, type Category, type Graph, type GraphNode, type NodeKind } from '../../code/graph';
import { NodeEditor } from '../../code/nodes/NodeEditor';
import { NodeProperties } from '../../code/nodes/NodeProperties';
import { createPatternService } from '../../code/native-pattern-service';
import { demoQuery, type Hap } from '../../code/pattern-service';
import { evaluate, type CodeError } from '../../code/sandbox';
import { useEngine } from '../../engine';
import { loadNativeModule, outputChangeStoppedPlayback } from '../../engine/native-engine';
import type { PadBank } from '../../engine/types';
import { useRouter } from '../../nav/router';
import { ControlButton, Segmented } from '../../ui/controls';
import { RecordButton } from '../../ui/record-button';
import { usePaletteFor } from '../../ui/cover';
import { confirmDialog, showToast } from '../../ui/dialog';
import { SarauIcon } from '../../ui/icons';
import { useFormFactor } from '../../ui/layout';
import { Screen, TopBar } from '../../ui/screen';
import { Sheet } from '../../ui/sheet';
import { hapticSuccess, hapticWarning } from '../../vendor/vitrola/haptics';
import { usePalette } from '../../vendor/vitrola/primitives';
import { EXAMPLES } from './examples';
import { useSharedTempo } from '../../config/settings';
import { normalizeTempo } from '../../config/tempo';
import { codeTempoBpm, cpsForBpm, describePatternOutput, sourceForGraph, withTempoLine } from './pattern-project';

const ADDABLE: NodeKind[] = ['source', 'mini', 'arg', 'fast', 'slow', 'rev', 'ply', 'euclid', 'degradeBy', 'every', 'off', 'early', 'late', 'struct', 'stack', 'slowcat', 'seq', 'control', 'output'];

const VIEW_OPTIONS = [{ id: 'code', label: 'Código' }, { id: 'nodes', label: 'Nós' }] as const;
const CATEGORY_LABEL: Record<Category, string> = { source: 'Fonte', transform: 'Transformação', combine: 'Combinação', control: 'Controle', output: 'Saída', code: 'Código' };

export function CodeScreen() {
  const engine = useEngine();
  const { route } = useRouter();
  const theme = usePalette();
  const insets = useSafeAreaInsets();
  const { width, height } = useFormFactor();
  const usableWidth = width - insets.left - insets.right;
  const wide = usableWidth >= 860;
  const compact = height < 490 || usableWidth < 430;
  const palette = usePaletteFor('modo-codigo-sarau');
  const [code, setCode] = useState(EXAMPLES[0].code);
  const [evaluatedCode, setEvaluatedCode] = useState<string | null>(null);
  const [error, setError] = useState<CodeError | null>(null);
  const [ast, setAst] = useState<Pattern | null>(null);
  const [graph, setGraph] = useState<Graph>({ nodes: [], edges: [], rootId: null });
  const [graphError, setGraphError] = useState<{ nodeId: string; message: string } | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [view, setView] = useState<'code' | 'nodes'>('code');
  const [playing, setPlaying] = useState(false);
  const [playbackError, setPlaybackError] = useState(false);
  const [sheet, setSheet] = useState<'examples' | 'add' | 'inspect' | null>(null);
  // Câmera do editor de nós: um nó em foco ou, com `nodeId: null`, o grafo inteiro enquadrado.
  const [frame, setFrame] = useState<{ nodeId: string | null }>({ nodeId: null });
  // `tempo`: cps explícito do código (`setbpm`/`setcps`), ou undefined. O andamento que toca é o
  // compartilhado entre Pads, Instrumentos, Estúdio e Código (`useSharedTempo`).
  const tempo = useRef<number | undefined>(undefined);
  const [sharedTempo, setSharedTempo] = useSharedTempo();
  const sharedTempoRef = useRef(sharedTempo);
  sharedTempoRef.current = sharedTempo;
  const playhead = useSharedValue(0);
  const ids = useRef(counterIds('u'));
  // Tamanho do canvas de nós e centro visível (coordenadas do grafo), informados pelo NodeEditor.
  const nodeViewport = useRef<{ width: number; height: number } | null>(null);
  const [viewportRevision, setViewportRevision] = useState(0);
  const viewCenter = useRef<{ x: number; y: number } | null>(null);
  // Verdadeiro depois que o usuário moveu/adicionou nós: aí o layout não é refeito sozinho.
  const layoutTouched = useRef(false);
  const codeRef = useRef(code);
  codeRef.current = code;
  const evaluatedRef = useRef(evaluatedCode);
  evaluatedRef.current = evaluatedCode;
  const undoToast = useRef<(() => void) | null>(null);
  const service = useMemo(() => createPatternService(engine, (bank, pad, velocity) => {
    engine.triggerPad(bank as PadBank, pad, velocity);
    setTimeout(() => engine.releasePad(bank as PadBank, pad), 90);
  }), [engine]);

  const stopPattern = useCallback(() => {
    service.stop();
    playhead.value = 0;
    setPlaying(false);
  }, [service, playhead]);

  useEffect(() => () => service.stop(), [service]);
  useEffect(() => {
    if (route !== 'code') {
      stopPattern();
      setPlaybackError(false);
      setSheet(null);
    }
  }, [route, stopPattern]);
  useEffect(() => {
    if (route !== 'code') return;
    const appState = AppState.addEventListener('change', state => {
      if (state === 'background') stopPattern();
    });
    const output = engine.kind === 'native' ? loadNativeModule()?.addListener('onOutputChange', event => {
      if (outputChangeStoppedPlayback(event)) stopPattern();
    }) : undefined;
    return () => { appState.remove(); output?.remove(); };
  }, [engine, route, stopPattern]);
  useEffect(() => {
    if (!playing || route !== 'code') return;
    const timer = setInterval(() => { playhead.value = service.currentCycle() ?? 0; }, 33);
    return () => clearInterval(timer);
  }, [playing, route, service, playhead]);

  const evaluateCode = useCallback((source: string, feedback: boolean, rebuildGraph = true): Pattern | null => {
    const result = evaluate(source);
    if (!result.ok) {
      setError(result.error);
      if (feedback) hapticWarning();
      return null;
    }
    setError(null);
    if (rebuildGraph) {
      setGraphError(null);
      const built = astToGraph(result.pattern, ids.current);
      layoutTouched.current = false;
      setGraph(nodeViewport.current ? arrangeFor(built, nodeViewport.current) : built);
      setSelected(null);
      setFrame({ nodeId: null });
      setEvaluatedCode(source);
    }
    setAst(result.pattern);
    tempo.current = result.cps;
    // `setbpm(…)` avaliado pelo usuário vira o andamento de todos os modos. A avaliação inicial
    // (sem `feedback`) não grava: abrir o Código não muda o andamento escolhido nos Pads.
    const explicit = codeTempoBpm(result.cps);
    if (explicit !== null && feedback) {
      const bpm = normalizeTempo(explicit, sharedTempoRef.current);
      sharedTempoRef.current = bpm;
      setSharedTempo(bpm);
    }
    setPlaybackError(false);
    if (feedback) hapticSuccess();
    return result.pattern;
  }, [setSharedTempo]);

  useEffect(() => { evaluateCode(EXAMPLES[0].code, false); }, [evaluateCode]);

  const schedule = useCallback((pattern: Pattern) => {
    service.setCps(tempo.current ?? cpsForBpm(sharedTempoRef.current));
    const accepted = service.schedule(pattern, 'cycle');
    setPlaybackError(!accepted);
    return accepted;
  }, [service]);

  // Andamento mudou em outro modo: a linha `setbpm` do código acompanha e o padrão já toca no novo valor.
  useEffect(() => {
    const explicit = codeTempoBpm(tempo.current);
    if (explicit !== null && Math.abs(explicit - sharedTempo) < 0.05) return;
    if (explicit !== null) {
      tempo.current = cpsForBpm(sharedTempo);
      const current = codeRef.current;
      const evaluated = evaluatedRef.current;
      const next = withTempoLine(current, sharedTempo);
      setCode(next);
      setEvaluatedCode(evaluated === current ? next : evaluated === null ? null : withTempoLine(evaluated, sharedTempo));
    }
    if (playing) service.setCps(tempo.current ?? cpsForBpm(sharedTempo));
  }, [sharedTempo, playing, service]);

  const run = useCallback(() => {
    Keyboard.dismiss();
    const pattern = evaluateCode(code, true, code !== evaluatedCode);
    if (pattern && playing) schedule(pattern);
  }, [code, evaluatedCode, evaluateCode, playing, schedule]);

  const onGraphChange = useCallback((next: Graph) => {
    setGraph(next);
    try {
      const nextAst = graphToAst(next);
      const source = sourceForGraph(nextAst, tempo.current, { previous: codeRef.current, detached: detachedPatterns(next) });
      setGraphError(null);
      setCode(source);
      setEvaluatedCode(source);
      setError(null);
      setAst(nextAst);
      if (playing) schedule(nextAst);
    } catch (e) {
      if (e instanceof GraphError) setGraphError({ nodeId: e.nodeId, message: e.message });
    }
  }, [playing, schedule]);

  const dirty = evaluatedCode !== code;
  const chooseView = (next: 'code' | 'nodes') => {
    if (next === 'nodes') {
      Keyboard.dismiss();
      if (dirty) {
        const pattern = evaluateCode(code, true);
        if (!pattern) return;
        if (playing) schedule(pattern);
      }
    }
    setView(next);
  };
  const togglePlay = () => {
    Keyboard.dismiss();
    if (playing) {
      stopPattern();
      setPlaybackError(false);
      if (engine.kind === 'native') {
        const native = loadNativeModule();
        if (native) native.silence?.() ?? native.command('{"type":"silence"}', -1);
      }
      return;
    }
    if (route !== 'code' || AppState.currentState === 'background') return;
    const pattern = dirty ? evaluateCode(code, true) : ast;
    if (!pattern) return;
    if (schedule(pattern)) setPlaying(true);
  };

  const previews = useMemo(() => {
    const out: Record<string, Hap[]> = {};
    for (const node of graph.nodes) {
      try {
        out[node.id] = demoQuery(graphToAst({ ...graph, rootId: node.id }), 0, 2).haps.slice(0, 64);
      } catch {
        out[node.id] = [];
      }
    }
    return out;
  }, [graph]);

  const addNode = (kind: NodeKind) => {
    // Perto do centro visível, sem mexer na câmera (achado #21): o zoom não pula.
    const probe = newNode(kind, ids.current(), 0, 0);
    const center = viewCenter.current ?? { x: NODE_W / 2 + 24, y: 80 };
    const node = placeNear(probe, center, graph);
    const next = { ...graph, nodes: [...graph.nodes, node] };
    layoutTouched.current = true;
    if (graph.nodes.length === 0) onGraphChange(next);
    else setGraph(next);
    setSelected(node.id);
    if (graph.nodes.length === 0) setFrame({ nodeId: null });
    setSheet(null);
    if (!wide) setView('nodes');
  };

  const arrange = () => {
    const next = nodeViewport.current ? arrangeFor(graph, nodeViewport.current) : arrangeFor(graph, { width: 800, height: 600 });
    layoutTouched.current = false;
    setGraph(next);
    setFrame({ nodeId: null });
  };

  const onNodeViewport = useCallback((size: { width: number; height: number }) => {
    const previous = nodeViewport.current;
    if (previous && Math.abs(previous.width - size.width) < 1 && Math.abs(previous.height - size.height) < 1) return;
    nodeViewport.current = size;
    setViewportRevision(v => v + 1);
  }, []);
  const onViewCenter = useCallback((center: { x: number; y: number }) => { viewCenter.current = center; }, []);
  const onNodeMove = useCallback((next: Graph) => { layoutTouched.current = true; setGraph(next); }, []);

  // Primeira vez que o canvas tem tamanho (ou girou a tela): escolhe o layout que enche a janela.
  useEffect(() => {
    if (!viewportRevision || layoutTouched.current || !nodeViewport.current) return;
    const size = nodeViewport.current;
    setGraph(current => (current.nodes.length ? arrangeFor(current, size) : current));
    setFrame({ nodeId: null });
  }, [viewportRevision]);

  const replaceWithExample = (source: string) => {
    const previous = code;
    undoToast.current?.();
    setCode(source);
    setError(null);
    setView('code');
    setSheet(null);
    if (previous === source) return;
    undoToast.current = showToast({
      message: 'Exemplo carregado no editor.',
      actionLabel: 'Desfazer',
      durationMs: 8000,
      onAction: () => { setCode(previous); setError(null); setView('code'); },
    });
  };

  const selectExample = (source: string) => {
    // Código editado à mão (diferente de todos os exemplos): confirma antes de trocar (achado #19).
    const edited = code.trim() !== '' && code !== source && !EXAMPLES.some(example => example.code === code);
    if (!edited) { replaceWithExample(source); return; }
    void confirmDialog({
      title: 'Trocar pelo exemplo?',
      message: 'O código atual no editor será substituído. Logo depois você ainda pode tocar em Desfazer.',
      confirmLabel: 'Usar exemplo',
      cancelLabel: 'Manter meu código',
    }).then(confirmed => { if (confirmed) replaceWithExample(source); });
  };

  const output = useMemo(() => describePatternOutput(ast), [ast]);
  const detachedCount = useMemo(() => detachedPatterns(graph).length, [graph]);
  const status = error ? 'Erro no código' : graphError ? 'Ajuste o grafo'
    : playbackError ? 'Falha ao enviar padrão' : dirty ? 'Alterações para avaliar'
      : playing ? 'Padrão ativo' : service.kind === 'demo' ? 'Demonstração sem áudio' : 'Padrão pronto';
  const openExamples = () => { Keyboard.dismiss(); setSheet('examples'); };
  const showCode = wide || view === 'code';
  const showNodes = wide || view === 'nodes';

  return (
    <Screen palette={palette} glowHeight={235}>
      <TopBar title="Código" subtitle={playing && status === 'Padrão ativo' && output === 'Saída em prévia visual' ? 'Prévia em andamento' : status} compact={compact} right={
        <View style={styles.transport}>
          <RecordButton label="codigo" />
          <ControlButton label="Avaliar o código" icon="check" text={compact ? undefined : 'Avaliar'} onPress={run} />
          <ControlButton label={playing ? 'Parar padrão' : 'Tocar padrão'} icon={playing ? 'stop' : 'play'}
            text={usableWidth >= 380 ? playing ? 'Parar' : 'Tocar' : undefined} active={playing} primary={!playing}
            onPress={togglePlay} disabled={!playing && Boolean(graphError) && !dirty} />
        </View>
      } />
      <View style={[styles.workspace, { paddingLeft: insets.left + 10, paddingRight: insets.right + 10, paddingBottom: insets.bottom + 8 }]}>
        <View style={styles.workspaceBar}>
          {!wide ? <View style={styles.grow}><Segmented label="Editor do padrão" value={view} onChange={chooseView} options={VIEW_OPTIONS} /></View>
            : <Text numberOfLines={1} style={[styles.workspaceTitle, { color: theme.muted, flex: 1 }]}>{output}</Text>}
          <ControlButton label="Exemplos de código" icon="library" text={usableWidth >= 350 ? 'Exemplos' : undefined} onPress={openExamples} />
        </View>
        {!wide && output && !dirty && height > 330 ? <Text style={[styles.workspaceTitle, { color: theme.muted }]} numberOfLines={1}>{output}</Text> : null}
        <View style={[styles.body, wide && styles.row]}>
          {showCode ? (
            <View style={styles.pane}>
              <CodeEditor value={code} onChange={text => { setCode(text); setError(null); }} error={error} onEvaluate={run} />
            </View>
          ) : null}
          {showNodes ? (
            <View style={styles.pane}>
              {dirty ? (
                <View style={[styles.graphGate, { backgroundColor: theme.surface, borderColor: theme.border }]}>
                  <Text style={[styles.workspaceTitle, { color: theme.muted }]}>Avalie o código para atualizar os nós.</Text>
                  <ControlButton label="Avaliar para atualizar os nós" text="Avaliar" icon="check" onPress={run} />
                </View>
              ) : (
                <NodeEditor graph={graph} onChange={onGraphChange} onLayoutChange={onNodeMove} selectedId={selected} onSelect={setSelected} previews={previews}
                  playhead={playhead} errorNodeId={graphError?.nodeId ?? null} frame={frame} onViewport={onNodeViewport} onViewCenter={onViewCenter} />
              )}
              {graphError ? <Text accessibilityLiveRegion="polite" style={[styles.issue, { color: theme.danger }]} numberOfLines={2}>{graphError.message}</Text>
                : !dirty && detachedCount > 0 ? <Text accessibilityLiveRegion="polite" style={[styles.issue, { color: theme.muted }]} numberOfLines={2}>
                  {detachedCount === 1 ? '1 nó não chega à Saída: ele fica como comentário no código.' : `${detachedCount} nós não chegam à Saída: eles ficam como comentários no código.`}
                </Text> : null}
              {!dirty ? <View style={styles.nodeTools}>
                <ControlButton label="Adicionar nó" icon="plus" text={compact ? undefined : 'Adicionar'} onPress={() => setSheet('add')} />
                <ControlButton label="Organizar nós" icon="mixer" text={compact ? undefined : 'Organizar'} onPress={arrange} disabled={!graph.nodes.length} />
                <ControlButton label="Propriedades do nó" icon="settings" text={compact ? undefined : 'Editar'} onPress={() => setSheet('inspect')} disabled={!selected} />
              </View> : null}
            </View>
          ) : null}
        </View>
      </View>

      <Sheet visible={route === 'code' && sheet !== null} onClose={() => setSheet(null)}
        title={sheet === 'examples' ? 'Exemplos de código' : sheet === 'add' ? 'Adicionar nó' : 'Propriedades do nó'}
        heightRatio={height < 490 ? 0.92 : 0.65}>
        {sheet === 'inspect' && selected ? (
          <NodeProperties graph={graph} nodeId={selected} onChange={onGraphChange} onClose={() => { setSelected(null); setSheet(null); }} />
        ) : sheet === 'examples' || sheet === 'add' ? (
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.sheetList}>
            {sheet === 'examples' ? EXAMPLES.map(example => (
              <PickerRow key={example.title} title={example.title} caption={example.detail} icon="code" selected={code === example.code} onPress={() => selectExample(example.code)} />
            )) : ADDABLE.map(kind => (
              <PickerRow key={kind} title={KIND_LABEL[kind]} caption={CATEGORY_LABEL[CATEGORY[kind]]} icon="plus" onPress={() => addNode(kind)} />
            ))}
          </ScrollView>
        ) : null}
      </Sheet>
    </Screen>
  );
}

function PickerRow({ title, caption, icon, selected, onPress }: {
  title: string; caption?: string; icon: 'code' | 'plus'; selected?: boolean; onPress: () => void;
}) {
  const theme = usePalette();
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ selected }} onPress={onPress}
      style={({ pressed }) => [styles.picker, { borderColor: theme.border, backgroundColor: pressed ? theme.elevated : theme.surface }]}>
      <View style={[styles.pickerIcon, { backgroundColor: theme.accentSoft }]}><SarauIcon name={icon} color={theme.accent} size={17} /></View>
      <View style={styles.grow}>
        <Text style={[styles.pickerTitle, { color: theme.ink }]}>{title}</Text>
        {caption ? <Text style={[styles.pickerCaption, { color: theme.muted }]}>{caption}</Text> : null}
      </View>
      <SarauIcon name={selected ? 'check' : 'chevronRight'} color={selected ? theme.accent : theme.muted} size={16} />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  workspace: { flex: 1, minHeight: 0, gap: 8, paddingTop: 8 },
  workspaceBar: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  workspaceTitle: { fontSize: 13, fontWeight: '600', paddingHorizontal: 5 },
  transport: { flexDirection: 'row', gap: 6 },
  grow: { flex: 1, minWidth: 0 },
  graphGate: { flex: 1, minHeight: 0, borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, alignItems: 'center', justifyContent: 'center', gap: 8, padding: 12 },
  row: { flexDirection: 'row', gap: 10 },
  body: { flex: 1, minHeight: 0 },
  pane: { flex: 1, minWidth: 0, minHeight: 0, gap: 7 },
  issue: { fontSize: 12, lineHeight: 17, paddingHorizontal: 4 },
  nodeTools: { flexDirection: 'row', gap: 6, justifyContent: 'flex-end' },
  sheetList: { paddingHorizontal: 14, paddingBottom: 12 },
  picker: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 57, paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth },
  pickerIcon: { width: 34, height: 34, borderRadius: 9, alignItems: 'center', justifyContent: 'center' },
  pickerTitle: { fontSize: 15, fontWeight: '700' },
  pickerCaption: { fontSize: 12, marginTop: 2 },
});

/** Põe o nó novo com o centro em `center`, descendo até não cobrir outro nó. */
function placeNear(node: GraphNode, center: { x: number; y: number }, graph: Graph): GraphNode {
  const height = nodeHeight(node, graph.edges);
  const x = Math.max(14, Math.round(center.x - NODE_W / 2));
  let y = Math.max(8, Math.round(center.y - height / 2));
  const overlaps = (top: number) => graph.nodes.some(other => {
    const otherHeight = nodeHeight(other, graph.edges);
    return x < other.x + NODE_W + 12 && other.x < x + NODE_W + 12 && top < other.y + otherHeight + 12 && other.y < top + height + 12;
  });
  for (let i = 0; i < 40 && overlaps(y); i++) y += 32;
  return { ...node, x, y };
}
