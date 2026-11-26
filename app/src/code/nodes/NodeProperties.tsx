import { useEffect, useMemo, useRef, useState } from 'react';
import { PanResponder, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { hapticSelection } from '../../vendor/vitrola/haptics';
import { usePalette } from '../../vendor/vitrola/primitives';
import { KIND_LABEL, PARAMS, removeNode, type Graph, type GraphNode, type NodeProps } from '../graph';
import { MiniParseError, parseMini } from '../mini';
import type { OutputTarget } from '../ast';
import { parseNodeNumber } from './numeric-input';

const CONTROL_NAMES = ['gain', 'pan', 'speed', 'begin', 'end', 'cut', 'lpf', 'hpf', 'room', 'delay', 'bank'];
const SOURCE_NAMES = ['s', 'note', 'n'];
const PAD_NAMES = ['bd', 'sd', 'hh', 'oh', 'cp', 'rim', 'lt', 'ht', 'mt', 'cr', 'rd', 'cb', 'perc', 'sh', 'tb', 'fx'];

/**
 * Painel de propriedades do nó selecionado (folha inferior no celular, painel lateral no iPad):
 * números com arraste fino, mini-notação com validação, seletor de som (Acervo/demonstração)
 * e destino da saída.
 */
export function NodeProperties({ graph, nodeId, onChange, onClose }: { graph: Graph; nodeId: string; onChange: (graph: Graph) => void; onClose?: () => void }) {
  const theme = usePalette();
  const node = graph.nodes.find(n => n.id === nodeId);
  if (!node) return null;
  const set = (props: NodeProps) => onChange({ ...graph, nodes: graph.nodes.map(n => (n.id === node.id ? { ...n, props } : n)) });
  const setParam = (key: string, value: number) => set({ ...node.props, params: { ...node.props.params, [key]: value } });
  const linked = (port: string) => graph.edges.some(e => e.to === node.id && e.port === port);
  return (
    <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <View style={styles.row}>
        <Text accessibilityRole="header" style={[styles.title, { color: theme.ink }]}>{KIND_LABEL[node.kind]}</Text>
        <View style={styles.flex} />
        <Chip label={graph.rootId === node.id ? 'Saída final' : 'Usar como saída final'} active={graph.rootId === node.id}
          onPress={() => onChange({ ...graph, rootId: node.id })} />
        <Chip label="Apagar nó" danger onPress={() => { onChange(removeNode(graph, node.id)); onClose?.(); }} />
      </View>

      {node.kind === 'source' ? (
        <>
          <Label>Tipo</Label>
          <Chips options={SOURCE_NAMES} value={node.props.name ?? 's'} onChange={name => set({ ...node.props, name })} labels={{ s: 'Som', note: 'Nota', n: 'Número' }} />
        </>
      ) : null}
      {node.kind === 'source' || node.kind === 'mini' ? (
        <>
          <Label>Mini-notação</Label>
          <MiniField value={node.props.text ?? ''} onChange={text => set({ ...node.props, text })} />
          {node.kind === 'source' && (node.props.name ?? 's') === 's' ? <SoundPicker onPick={sound => set({ ...node.props, text: `${(node.props.text ?? '').trim()} ${sound}`.trim() })} /> : null}
        </>
      ) : null}
      {node.kind === 'atom' ? (
        <>
          <Label>Valor</Label>
          <TextInput value={String(node.props.value ?? '')} onChangeText={v => set({ ...node.props, value: v !== '' && Number.isFinite(Number(v)) ? Number(v) : v })}
            autoCapitalize="none" autoCorrect={false} accessibilityLabel="Valor" style={[styles.input, { color: theme.ink, borderColor: theme.border, backgroundColor: theme.elevated }]} />
        </>
      ) : null}
      {node.kind === 'control' ? (
        <>
          <Label>Controle</Label>
          <Chips options={CONTROL_NAMES} value={node.props.name ?? 'gain'} onChange={name => set({ ...node.props, name })} />
        </>
      ) : null}
      {(PARAMS[node.kind] ?? []).map(p => (
        <View key={p.key} style={styles.field}>
          <Label>{p.label}{linked(p.key) ? ' — ligado a um padrão' : ''}</Label>
          {linked(p.key) ? null : (
            <DragNumber label={p.label} value={node.props.params?.[p.key] ?? p.default} min={p.min} max={p.max} step={p.step} onChange={v => setParam(p.key, v)} />
          )}
        </View>
      ))}
      {(node.kind === 'seq' || node.kind === 'slowcat') ? (
        <>
          <Label>Pesos (opcional, separados por espaço)</Label>
          <TextInput defaultValue={node.props.weights?.join(' ') ?? ''} onEndEditing={e => {
            const parts = e.nativeEvent.text.trim().split(/\s+/).filter(Boolean).map(Number);
            set({ ...node.props, weights: parts.length && parts.every(x => Number.isFinite(x) && x >= 0) ? parts : undefined });
          }} keyboardType="numbers-and-punctuation" accessibilityLabel="Pesos" style={[styles.input, { color: theme.ink, borderColor: theme.border, backgroundColor: theme.elevated }]} />
        </>
      ) : null}
      {node.kind === 'output' ? <OutputPicker target={node.props.target ?? { kind: 'pads', bank: 0 }} onChange={target => set({ ...node.props, target })} /> : null}
      {node.kind === 'every' || node.kind === 'off' ? (
        <Text style={[styles.note, { color: theme.muted }]}>Ligue na entrada "transformação" uma cadeia que começa num nó "Entrada (x)" — é o x de x ⇒ x.rev().</Text>
      ) : null}
    </ScrollView>
  );
}

function Label({ children }: { children: React.ReactNode }) {
  const theme = usePalette();
  return <Text style={[styles.label, { color: theme.muted }]}>{children}</Text>;
}

function Chip({ label, active, danger, onPress }: { label: string; active?: boolean; danger?: boolean; onPress: () => void }) {
  const theme = usePalette();
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ selected: active }} onPress={() => { hapticSelection(); onPress(); }}
      style={({ pressed }) => [styles.chip, { backgroundColor: active ? theme.accent : theme.elevated, borderColor: danger ? theme.danger : theme.border, opacity: pressed ? 0.7 : 1 }]}>
      <Text style={{ color: active ? theme.accentInk : danger ? theme.danger : theme.ink, fontWeight: '700', fontSize: 13 }}>{label}</Text>
    </Pressable>
  );
}

function Chips({ options, value, onChange, labels }: { options: string[]; value: string; onChange: (v: string) => void; labels?: Record<string, string> }) {
  return (
    <View style={styles.wrap}>
      {options.map(o => <Chip key={o} label={labels?.[o] ?? o} active={o === value} onPress={() => onChange(o)} />)}
    </View>
  );
}

/** Campo de mini-notação: valida enquanto digita e só aplica texto que faz parse. */
function MiniField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const theme = usePalette();
  const [text, setText] = useState(value);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setText(value); setError(null); }, [value]);
  const update = (next: string) => {
    setText(next);
    try {
      parseMini(next);
      setError(null);
      onChange(next);
    } catch (e) {
      setError(e instanceof MiniParseError ? `coluna ${e.col}: ${e.message}` : 'mini-notação inválida');
    }
  };
  return (
    <View style={styles.field}>
      <TextInput value={text} onChangeText={update} autoCapitalize="none" autoCorrect={false} spellCheck={false} accessibilityLabel="Mini-notação"
        style={[styles.input, styles.mono, { color: theme.ink, borderColor: error ? theme.danger : theme.border, backgroundColor: theme.elevated }]} />
      {error ? <Text accessibilityLiveRegion="polite" style={{ color: theme.danger, fontSize: 12 }}>{error}</Text> : null}
    </View>
  );
}

/** Nomes que o agendador resolve para os slots 1–16 do banco escolhido. */
function SoundPicker({ onPick }: { onPick: (sound: string) => void }) {
  const theme = usePalette();
  return (
    <View style={styles.field}>
      <Label>Inserir nome de pad</Label>
      <ScrollView horizontal keyboardShouldPersistTaps="handled" showsHorizontalScrollIndicator={false} contentContainerStyle={styles.wrapRow}>
        {PAD_NAMES.map((sound, index) => (
          <Pressable key={sound} accessibilityRole="button" accessibilityLabel={`Inserir ${sound}, pad ${index + 1}`} onPress={() => { hapticSelection(); onPick(sound); }}
            style={({ pressed }) => [styles.chip, { backgroundColor: theme.surface, borderColor: theme.border, opacity: pressed ? 0.7 : 1 }]}>
            <Text style={[styles.mono, { color: theme.ink, fontSize: 13 }]}>{sound} <Text style={{ color: theme.muted }}>{index + 1}</Text></Text>
          </Pressable>
        ))}
      </ScrollView>
    </View>
  );
}

function OutputPicker({ target, onChange }: { target: OutputTarget; onChange: (t: OutputTarget) => void }) {
  const theme = usePalette();
  return (
    <View style={styles.field}>
      <Label>Destino</Label>
      <Chips options={['pads', 'inst', 'track']} value={target.kind} labels={{ pads: 'Pads', inst: 'Instrumento (prévia)', track: 'Estúdio (prévia)' }}
        onChange={kind => onChange(kind === 'pads' ? { kind: 'pads', bank: 0 } : kind === 'inst' ? { kind: 'inst', id: 'violao' } : { kind: 'track', name: 'Beat 1' })} />
      {target.kind === 'pads' ? (
        <Chips options={['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']} value={'ABCDEFGH'[target.bank]} onChange={b => onChange({ kind: 'pads', bank: 'ABCDEFGH'.indexOf(b) })} />
      ) : (
        <TextInput value={target.kind === 'inst' ? target.id : target.name} onChangeText={v => onChange(target.kind === 'inst' ? { kind: 'inst', id: v } : { kind: 'track', name: v })}
          accessibilityLabel={target.kind === 'inst' ? 'Instrumento do Acervo' : 'Nome da faixa'} autoCapitalize="none"
          style={[styles.input, { color: theme.ink, borderColor: theme.border, backgroundColor: theme.elevated }]} />
      )}
    </View>
  );
}

/** Número com arraste fino na horizontal (passo/8 por ponto), botões −/+ e digitação. */
export function DragNumber({ label, value, min, max, step, onChange }: { label: string; value: number; min: number; max: number; step: number; onChange: (v: number) => void }) {
  const theme = usePalette();
  const [draft, setDraft] = useState<string | null>(null);
  const startValue = useRef(value);
  const latest = useRef(value);
  latest.current = value;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const round = (v: number) => Math.min(max, Math.max(min, Math.round(v / (step / 8)) * (step / 8)));
  const responder = useMemo(() => PanResponder.create({
    onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dx) > 6 && Math.abs(g.dx) > Math.abs(g.dy),
    onPanResponderTerminationRequest: () => false,
    onPanResponderGrant: () => { startValue.current = latest.current; },
    onPanResponderMove: (_, g) => onChangeRef.current(round(startValue.current + (g.dx / 8) * (step / 8))),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [min, max, step]);
  const text = Number(value.toFixed(4)).toString();
  return (
    <View style={styles.row}>
      <Chip label="−" onPress={() => onChange(round(value - step))} />
      <View {...responder.panHandlers} accessible accessibilityRole="adjustable" accessibilityLabel={label} accessibilityValue={{ text }}
        accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
        onAccessibilityAction={e => onChange(round(value + (e.nativeEvent.actionName === 'increment' ? step : -step)))}
        style={[styles.drag, { backgroundColor: theme.elevated, borderColor: theme.border }]}>
        <Text style={[styles.mono, { color: theme.ink, fontSize: 16, fontWeight: '800' }]}>{text}</Text>
        <Text style={{ color: theme.muted, fontSize: 10 }}>arraste ↔</Text>
      </View>
      <Chip label="+" onPress={() => onChange(round(value + step))} />
      <TextInput value={draft ?? String(value)} onChangeText={setDraft} keyboardType="numbers-and-punctuation" accessibilityLabel={`${label}, digitar`}
        onEndEditing={({ nativeEvent }) => {
          setDraft(null);
          if (nativeEvent.text === String(value)) return;
          const next = parseNodeNumber(nativeEvent.text, min, max);
          if (next !== null && next !== value) onChange(next);
        }}
        style={[styles.input, styles.small, { color: theme.ink, borderColor: theme.border, backgroundColor: theme.elevated }]} />
    </View>
  );
}

const styles = StyleSheet.create({
  content: { padding: 14, gap: 10 },
  flex: { flex: 1 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
  title: { fontSize: 18, fontWeight: '900' },
  label: { fontSize: 12, fontWeight: '800', textTransform: 'uppercase', letterSpacing: 0.6 },
  note: { fontSize: 12, lineHeight: 17 },
  field: { gap: 6 },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  wrapRow: { gap: 6 },
  chip: { minHeight: 44, minWidth: 44, paddingHorizontal: 12, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, alignItems: 'center', justifyContent: 'center' },
  input: { minHeight: 44, borderWidth: 1, borderRadius: 10, paddingHorizontal: 10, fontSize: 15 },
  small: { width: 84 },
  mono: { fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }) },
  drag: { minWidth: 96, minHeight: 44, borderRadius: 10, borderWidth: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 10 },
});
