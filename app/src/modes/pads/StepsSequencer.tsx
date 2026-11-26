import { useEffect, useRef, useState, type ComponentRef } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { formatTempo } from '../../config/tempo';
import { ControlButton, Segmented } from '../../ui/controls';
import { hapticSelection } from '../../vendor/vitrola/haptics';
import { usePalette } from '../../vendor/vitrola/primitives';
import type { PadAssignment } from './PadGrid';
import { BANK_LABELS, type BankColors } from './pad-math';
import { STEP_COUNT, describeSteps, patternSummary } from './step-pattern';

const PAD_TAB_WIDTH = 44;
const STEP_GROUPS = [0, 4, 8, 12];
const VIEWS = [{ id: 'pad', label: 'Um pad' }, { id: 'pattern', label: 'Padrão inteiro' }] as const;
type View_ = typeof VIEWS[number]['id'];
const OVERVIEW_LABEL = 64;
const OVERVIEW_ROW = 30;

export function StepsSequencer({ bank, pad, bpm, colors, rows, assignments, onPad, onStep, onStepAt, onSample, onPlay, onStop,
  currentStep, playing, canPlay, playbackError, demo, width }: {
  bank: number;
  pad: number;
  bpm: number;
  colors: BankColors;
  rows: Readonly<Record<number, readonly boolean[]>>;
  assignments: Record<number, PadAssignment | undefined>;
  onPad: (pad: number) => void;
  onStep: (step: number) => void;
  /** Marca/desmarca um passo de qualquer pad (visão do padrão inteiro). */
  onStepAt: (pad: number, step: number) => void;
  onSample: () => void;
  onPlay: () => void;
  onStop: () => void;
  currentStep: number | null;
  playing: boolean;
  canPlay: boolean;
  playbackError: boolean;
  demo: boolean;
  width: number;
}) {
  const theme = usePalette();
  const [view, setView] = useState<View_>('pad');
  const rail = useRef<ComponentRef<typeof ScrollView>>(null);
  const row = rows[pad];
  const sample = assignments[pad];
  const columns = width >= 770 ? 4 : width >= 390 ? 2 : 1;
  const groupWidth = Math.floor((width - 20 - (columns - 1) * 6) / columns);
  const status = playbackError ? 'Não foi possível tocar. Tente novamente.'
    : demo ? 'Demonstração sem áudio'
    : !canPlay ? 'Marque passos em um pad com sample para tocar.' : null;

  useEffect(() => {
    rail.current?.scrollTo({ x: Math.max(0, (PAD_TAB_WIDTH + 4) * pad - (width - PAD_TAB_WIDTH) / 2), animated: false });
  }, [pad, width, view]);
  const summary = patternSummary(rows, index => Boolean(assignments[index]));
  const cell = Math.max(12, Math.floor((width - 20 - OVERVIEW_LABEL - 6 - 3 * 4) / STEP_COUNT));

  return (
    <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <View style={styles.transport}>
        <View style={styles.track}>
          <Text style={[styles.meta, { color: theme.muted }]}>Banco {BANK_LABELS[bank]} · {formatTempo(bpm)}</Text>
          <Text numberOfLines={1} style={[styles.sample, { color: theme.ink }]}>
            {view === 'pattern' ? `${summary.filter(item => item.steps.length > 0).length} de 16 pads com passos` : sample?.name ?? `Pad ${pad + 1} vazio`}
          </Text>
        </View>
        {!sample && view === 'pad' ? <ControlButton label={`Escolher sample para o pad ${pad + 1}`} icon="plus" onPress={onSample} /> : null}
        <ControlButton label={playing ? 'Parar sequência' : 'Tocar sequência'} text={playing ? 'Parar' : 'Tocar'}
          icon={playing ? 'stop' : 'play'} active={playing} primary={!playing} disabled={!canPlay && !playing}
          onPress={playing ? onStop : onPlay} />
      </View>
      <Segmented label="Visão do sequenciador" options={VIEWS} value={view} onChange={setView} />
      {view === 'pattern' ? (
        <View style={styles.overview}>
          {summary.map(item => {
            const selected = item.pad === pad;
            const name = assignments[item.pad]?.name;
            return (
              <View key={item.pad} style={[styles.overviewRow, selected && { backgroundColor: theme.elevated }]}>
                <Pressable accessibilityRole="button" accessibilityState={{ selected }}
                  accessibilityLabel={`Pad ${item.pad + 1}${name ? `, ${name}` : ', vazio'}: ${describeSteps(item.steps)}`}
                  accessibilityHint="Abre os passos deste pad"
                  onPress={() => { hapticSelection(); onPad(item.pad); setView('pad'); }}
                  style={[styles.overviewLabel, { width: OVERVIEW_LABEL, borderColor: selected ? colors.lit : 'transparent' }]}>
                  <Text style={[styles.number, { color: item.loaded ? theme.ink : theme.muted }]}>{String(item.pad + 1).padStart(2, '0')}</Text>
                  <Text numberOfLines={1} style={[styles.overviewName, { color: theme.muted }]}>{name ?? '—'}</Text>
                </Pressable>
                {/* Os passos aqui são atalho visual; com leitor de tela, cada pad abre a visão "Um pad". */}
                <View style={styles.overviewSteps} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
                  {STEP_GROUPS.map(start => (
                    <View key={start} style={styles.overviewGroup}>
                      {Array.from({ length: 4 }, (_, offset) => {
                        const step = start + offset;
                        const on = item.steps.includes(step);
                        const current = currentStep === step;
                        return (
                          <Pressable key={step} hitSlop={{ top: 4, bottom: 4 }}
                            onPress={() => { hapticSelection(); onStepAt(item.pad, step); }}
                            style={[styles.overviewCell, {
                              width: cell,
                              backgroundColor: on ? colors.lit : current ? theme.elevated : theme.background,
                              borderColor: current ? theme.ink : on ? colors.lit : theme.border,
                              opacity: item.loaded || on ? 1 : 0.55,
                            }]} />
                        );
                      })}
                    </View>
                  ))}
                </View>
              </View>
            );
          })}
        </View>
      ) : <>
      <ScrollView ref={rail} horizontal accessibilityRole="tablist" accessibilityLabel="Pads da sequência"
        showsHorizontalScrollIndicator={false} contentContainerStyle={styles.rail}>
        {Array.from({ length: 16 }, (_, index) => {
          const selected = index === pad;
          const hasSteps = Boolean(rows[index]?.some(Boolean));
          return (
            <Pressable key={index} accessibilityRole="tab" accessibilityState={{ selected }}
              accessibilityLabel={`Editar passos do pad ${index + 1}`}
              accessibilityHint={assignments[index]?.name ?? 'Pad vazio'}
              onPress={() => { hapticSelection(); onPad(index); }}
              style={({ pressed }) => [styles.padTab, {
                backgroundColor: selected ? theme.elevated : pressed ? theme.elevated : theme.background,
                borderColor: selected ? colors.lit : theme.border,
              }]}>
              <Text style={[styles.number, { color: selected ? theme.ink : theme.muted }]}>{String(index + 1).padStart(2, '0')}</Text>
              {hasSteps ? <View style={[styles.tabMark, { backgroundColor: colors.lit }]} /> : null}
            </Pressable>
          );
        })}
      </ScrollView>
      <View style={styles.steps}>
        {STEP_GROUPS.map(start => (
          <View key={start} style={[styles.stepGroup, { width: groupWidth }]}>
            {Array.from({ length: 4 }, (_, offset) => {
              const index = start + offset;
              const checked = row?.[index] ?? false;
              const current = currentStep === index;
              return (
                <Pressable key={index} accessibilityRole="checkbox" accessibilityLabel={`Passo ${index + 1}`}
                  accessibilityState={{ checked }} onPress={() => { hapticSelection(); onStep(index); }}
                  style={({ pressed }) => [styles.step, {
                    backgroundColor: checked ? colors.lit : pressed || current ? theme.elevated : theme.background,
                    borderColor: current ? theme.ink : checked ? colors.lit : theme.border,
                    borderWidth: current ? 2 : StyleSheet.hairlineWidth,
                  }]}>
                  <Text style={[styles.number, { color: checked ? colors.litInk : theme.ink }]}>{index + 1}</Text>
                </Pressable>
              );
            })}
          </View>
        ))}
      </View>
      </>}
      {status ? <Text accessibilityLiveRegion="polite" style={[styles.meta, { color: playbackError ? theme.danger : theme.muted }]}>
        {status}
      </Text> : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 10, gap: 10 },
  transport: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  track: { flex: 1, minWidth: 0, gap: 2 },
  meta: { fontSize: 12, fontWeight: '600' },
  sample: { fontSize: 16, fontWeight: '700', letterSpacing: -0.25 },
  rail: { flexDirection: 'row', gap: 4 },
  padTab: { width: PAD_TAB_WIDTH, minHeight: 44, justifyContent: 'center', alignItems: 'center',
    borderRadius: 8, borderCurve: 'continuous', borderWidth: StyleSheet.hairlineWidth },
  tabMark: { position: 'absolute', bottom: 4, width: 9, height: 2, borderRadius: 1 },
  steps: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  stepGroup: { flexDirection: 'row', gap: 2 },
  step: { flex: 1, minHeight: 44, alignItems: 'center', justifyContent: 'center', borderRadius: 8, borderCurve: 'continuous' },
  number: { fontSize: 12, fontWeight: '700', fontVariant: ['tabular-nums'] },
  overview: { gap: 2 },
  overviewRow: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: OVERVIEW_ROW, borderRadius: 6 },
  overviewLabel: { minHeight: OVERVIEW_ROW, flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 4,
    borderRadius: 6, borderWidth: 1 },
  overviewName: { flex: 1, fontSize: 10, fontWeight: '600' },
  overviewSteps: { flexDirection: 'row', gap: 4 },
  overviewGroup: { flexDirection: 'row', gap: 1 },
  overviewCell: { height: OVERVIEW_ROW - 8, borderRadius: 3, borderWidth: StyleSheet.hairlineWidth },
});
