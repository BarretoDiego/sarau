import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from 'react';
import { ActivityIndicator, AppState, Pressable, ScrollView, StyleSheet, Text, View, useColorScheme } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useSettings, useSharedTempo } from '../../config/settings';
import { TEMPO_MAX, TEMPO_MIN, formatTempo, formatTempoValue } from '../../config/tempo';
import { useEngine } from '../../engine';
import { loadNativeModule, outputChangeStoppedPlayback } from '../../engine/native-engine';
import type { NoteRepeatDivision, PadBank } from '../../engine/types';
import { useLibrary } from '../../library/provider';
import type { LibraryTrack } from '../../library/types';
import { useRouter } from '../../nav/router';
import { ControlButton, Fader } from '../../ui/controls';
import { RecordButton } from '../../ui/record-button';
import { Cover, usePaletteFor } from '../../ui/cover';
import { SarauIcon } from '../../ui/icons';
import { useFormFactor } from '../../ui/layout';
import { LibraryPanel, LibrarySheet, type PickTarget } from '../../ui/library-panel';
import { DemoBadge, Screen } from '../../ui/screen';
import { Sheet } from '../../ui/sheet';
import { hapticMedium, hapticSelection } from '../../vendor/vitrola/haptics';
import { usePalette } from '../../vendor/vitrola/primitives';
import { BANK_LABELS, bankColors, tapTempo } from './pad-math';
import { PadGrid, type PadAssignment, type PadImportStatus } from './PadGrid';
import { StepsSequencer } from './StepsSequencer';
import { STEP_COUNT, stepPattern } from './step-pattern';
import { usePadSequence } from './use-pad-sequence';

type Panel = 'steps' | 'library' | 'repeat' | 'tempo' | null;
type PadImport = { status: PadImportStatus; track: LibraryTrack };
const REPEATS: (NoteRepeatDivision | null)[] = [null, '1/4', '1/8', '1/8T', '1/16', '1/16T', '1/32', '1/32T'];
const VITROLA_EXCERPT_SEC = 8;
const PAD_GAP = 7;
const BOARD_PADDING = 8;
const slot = (bank: number, pad: number) => `${bank}:${pad}`;

export function PadsScreen() {
  const theme = usePalette();
  const engine = useEngine();
  const library = useLibrary();
  const { settings } = useSettings();
  const { route, intent, consume } = useRouter();
  const insets = useSafeAreaInsets();
  const { width, height } = useFormFactor();
  const [bank, setBank] = useState<PadBank>(0);
  const [selectedByBank, setSelectedByBank] = useState<Partial<Record<PadBank, number>>>({});
  const [panel, setPanel] = useState<Panel>(null);
  const [returnToSteps, setReturnToSteps] = useState(false);
  const [repeat, setRepeat] = useState<NoteRepeatDivision | null>(null);
  const [fullLevel, setFullLevel] = useState(false);
  // Andamento comum a Pads, Instrumentos, Estúdio e Código (Ajustes); o DJ tem o seu.
  const [bpm, setBpm] = useSharedTempo();
  const [assignments, setAssignments] = useState<Record<string, PadAssignment>>({});
  const [imports, setImports] = useState<Record<string, PadImport>>({});
  const [steps, setSteps] = useState<Partial<Record<PadBank, Record<number, boolean[]>>>>({});
  const [viewportHeight, setViewportHeight] = useState(0);
  const [contentHeight, setContentHeight] = useState(0);
  const taps = useRef<number[]>([]);
  const loading = useRef(new Set<string>());
  const repeatTouches = useRef(new Map<number, { bank: PadBank; pad: number }>());
  const repeatingPad = useRef<{ bank: PadBank; pad: number } | null>(null);
  const active = route === 'pads';
  const activeRef = useRef(active);
  activeRef.current = active;
  const native = useMemo(() => engine.kind === 'native' ? loadNativeModule() : null, [engine]);

  const selected = selectedByBank[bank] ?? 0;
  const selectedSlot = slot(bank, selected);
  const selectedSample = assignments[selectedSlot];
  const pending = imports[selectedSlot];
  const palette = usePaletteFor(selectedSample?.coverSeed ?? `bank-${bank}`);
  const scheme = useColorScheme() === 'light' ? 'light' : 'dark';
  const activeBank = bankColors(bank, scheme);
  const { bankSamples, bankImports } = useMemo(() => {
    const bankSamples: Record<number, PadAssignment | undefined> = {};
    const bankImports: Record<number, PadImportStatus | undefined> = {};
    for (let pad = 0; pad < 16; pad++) {
      const key = slot(bank, pad);
      bankSamples[pad] = assignments[key];
      bankImports[pad] = imports[key]?.status;
    }
    return { bankSamples, bankImports };
  }, [assignments, imports, bank]);
  const loadedBanks = useMemo(() => new Set(Object.keys(assignments).map(key => Number(key.split(':')[0]))), [assignments]);
  const bankSteps = steps[bank];
  const pattern = useMemo(() => stepPattern(bank, bankSteps ?? {}, pad => Boolean(bankSamples[pad])),
    [bank, bankSteps, bankSamples]);
  const sequence = usePadSequence(engine, pattern, bpm, active, panel === 'steps');

  useEffect(() => { if (active) engine.setBpm(bpm); }, [active, bpm, engine]);

  const setSelected = useCallback((pad: number) => {
    setSelectedByBank(current => current[bank] === pad ? current : { ...current, [bank]: pad });
  }, [bank]);

  const assign = useCallback((track: LibraryTrack, targetBank: PadBank, targetPad: number) => {
    const target = slot(targetBank, targetPad);
    if (loading.current.has(target)) return;
    loading.current.add(target);
    setImports(current => ({ ...current, [target]: { status: 'loading', track } }));
    const fromVitrola = track.source === 'vitrola';
    const region = fromVitrola ? { startSecs: 0, endSecs: VITROLA_EXCERPT_SEC } : null;
    engine.loadPad(targetBank, targetPad, library.trackSource(track), region, ok => {
      loading.current.delete(target);
      setImports(current => {
        if (!ok) return { ...current, [target]: { status: 'failed', track } };
        const next = { ...current };
        delete next[target];
        return next;
      });
      if (!ok) return;
      const excerpt = fromVitrola && (track.durationSecs === undefined || track.durationSecs > VITROLA_EXCERPT_SEC);
      setAssignments(current => ({ ...current, [target]: {
        name: track.title, coverSeed: track.coverSeed, coverUri: track.coverUrl, excerpt,
      } }));
      if (activeRef.current && AppState.currentState !== 'background') hapticMedium();
    });
  }, [engine, library]);

  // Demo tem um kit visual e usa o mesmo carregamento do motor da sessão.
  useEffect(() => {
    if (!library.demo) return;
    let active = true;
    void library.browse('demo').then(({ tracks }) => {
      if (!active || !tracks.length) return;
      const names = ['Bumbo', 'Caixa', 'Chimbal', 'Aberto', 'Palma', 'Tom', 'Shaker', 'Crash', 'Baixo', 'Acorde', 'Vocal', 'Stab', 'Corte 1', 'Corte 2', 'Corte 3', 'Corte 4'];
      names.forEach((name, pad) => {
        const track = tracks[pad % tracks.length];
        engine.loadPad(0, pad, library.trackSource(track), { startSecs: pad * 0.5, endSecs: pad * 0.5 + 0.5 }, ok => {
          if (!active || !ok) return;
          setAssignments(current => ({ ...current, [slot(0, pad)]: { name, coverSeed: track.coverSeed } }));
        });
      });
    });
    return () => { active = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const applyRepeat = useCallback((target: typeof repeatingPad.current, division: NoteRepeatDivision | null) => {
    const previous = repeatingPad.current;
    if (previous && (previous !== target || !division)) engine.setNoteRepeat(previous.bank, previous.pad, null, 0.5);
    if (target && division) engine.setNoteRepeat(target.bank, target.pad, division, 0.5);
    repeatingPad.current = division ? target : null;
  }, [engine]);

  const clearRepeats = useCallback(() => {
    repeatTouches.current.clear();
    applyRepeat(null, null);
  }, [applyRepeat]);
  const stopPads = useCallback(() => {
    clearRepeats();
    sequence.silence();
  }, [clearRepeats, sequence.silence]);
  const changeBank = useCallback((next: PadBank) => {
    if (next === bank) return;
    if (sequence.playing) stopPads();
    else clearRepeats();
    setBank(next);
  }, [bank, clearRepeats, sequence.playing, stopPads]);

  useEffect(() => {
    if (!active || intent?.kind !== 'pads-sample') return;
    const targetBank = (intent.bank ?? bank) as PadBank;
    const targetPad = intent.pad ?? selectedByBank[targetBank] ?? 0;
    changeBank(targetBank);
    setSelectedByBank(current => ({ ...current, [targetBank]: targetPad }));
    setPanel(null);
    setReturnToSteps(false);
    assign(intent.track, targetBank, targetPad);
    consume();
  }, [active, intent, consume, assign, bank, selectedByBank, changeBank]);

  useEffect(() => {
    if (!active) {
      setPanel(null);
      setReturnToSteps(false);
      clearRepeats();
      return;
    }
    const visibility = AppState.addEventListener('change', state => { if (state === 'background') clearRepeats(); });
    const output = native?.addListener('onOutputChange', event => {
      if (outputChangeStoppedPlayback(event)) clearRepeats();
    });
    return () => { visibility.remove(); output?.remove(); };
  }, [active, clearRepeats, native]);

  const trigger = useCallback((pad: number, velocity: number) => {
    engine.triggerPad(bank, pad, velocity);
    const target = { bank, pad };
    repeatTouches.current.set(pad, target);
    if (repeat) applyRepeat(target, repeat);
  }, [engine, bank, repeat, applyRepeat]);

  const release = useCallback((pad: number) => {
    engine.releasePad(bank, pad);
    const target = repeatTouches.current.get(pad);
    if (target?.bank !== bank) return;
    repeatTouches.current.delete(pad);
    if (target === repeatingPad.current) applyRepeat(Array.from(repeatTouches.current.values()).at(-1) ?? null, repeat);
  }, [engine, bank, repeat, applyRepeat]);

  const chooseRepeat = (next: NoteRepeatDivision | null) => {
    if (next !== repeat) {
      setRepeat(next);
      applyRepeat(Array.from(repeatTouches.current.values()).at(-1) ?? null, next);
    }
    setPanel(null);
  };

  const tap = useCallback(() => {
    taps.current = [...taps.current.slice(-7), Date.now()];
    const next = tapTempo(taps.current);
    if (next) setBpm(next);
  }, [setBpm]);

  const toggleStep = useCallback((step: number, pad = selected) => {
    setSteps(current => {
      const bankRows = current[bank] ?? {};
      const row = [...(bankRows[pad] ?? Array<boolean>(STEP_COUNT).fill(false))];
      row[step] = !row[step];
      return { ...current, [bank]: { ...bankRows, [pad]: row } };
    });
  }, [bank, selected]);

  const availableWidth = width - insets.left - insets.right - 24;
  const availableHeight = height - insets.top - insets.bottom - 18;
  const landscape = width > height && availableWidth >= 510;
  const spacious = availableWidth >= 760;
  const portraitRail = Math.min(516, availableWidth);
  const sideRail = Math.min(spacious ? 470 : 380, Math.floor((availableWidth - 14) * 0.48));
  const boardWidth = landscape ? availableWidth - sideRail - 14 : portraitRail;
  const idealSize = Math.min(boardWidth - BOARD_PADDING * 2, landscape ? availableHeight - 16 : availableHeight - 226, 500);
  const minSize = 44 * 4 + PAD_GAP * 3;
  const gridSize = Math.floor(Math.min(boardWidth - BOARD_PADDING * 2, Math.max(minSize, idealSize)));
  const railWidth = landscape ? sideRail : portraitRail;
  const shouldScroll = contentHeight > viewportHeight + 1;
  const panelWidth = width <= 960 ? width - insets.left - insets.right : 960;
  const libraryTitle = `Biblioteca · Banco ${BANK_LABELS[bank]}, pad ${selected + 1}`;
  const panelTitle = panel === 'library' ? libraryTitle : panel === 'repeat' ? 'Repetição' : panel === 'tempo' ? 'Andamento' : 'Sequenciador';
  // Além do pad selecionado, oferece o próximo pad livre do banco (carregar vários sons em sequência).
  const freePad = (() => {
    for (let offset = 1; offset < 16; offset++) {
      const pad = (selected + offset) % 16;
      if (!bankSamples[pad] && !bankImports[pad]) return pad;
    }
    return null;
  })();
  const libraryTargets: PickTarget[] = [
    { id: 'pad', label: `Pad ${selected + 1}`, accessibilityLabel: `Colocar no pad ${selected + 1} do banco ${BANK_LABELS[bank]}` },
    ...(freePad !== null && bankSamples[selected] ? [{ id: 'free', label: `Pad ${freePad + 1}`,
      accessibilityLabel: `Colocar no pad livre ${freePad + 1} do banco ${BANK_LABELS[bank]}` }] : []),
  ];
  const openLibrary = (fromSteps: boolean) => {
    setReturnToSteps(fromSteps);
    setPanel('library');
  };
  const closePanel = () => {
    setPanel(panel === 'library' && returnToSteps ? 'steps' : null);
    setReturnToSteps(false);
  };
  const top = <PadsHeader bpm={bpm} demo={library.demo} onBpm={() => setPanel('tempo')} onTap={tap} onStop={loadedBanks.size > 0 ? stopPads : undefined} />;
  const monitor = <SampleMonitor bank={bank} pad={selected} sample={selectedSample} pending={pending}
    onLibrary={() => openLibrary(false)} onRetry={() => pending && assign(pending.track, bank, selected)} />;
  const banks = <BankBar bank={bank} loaded={loadedBanks} onBank={b => changeBank(b as PadBank)} width={railWidth} />;
  const bottom = (
    <View style={styles.actions}>
      <ControlButton label="Nível máximo em todos os toques" text="Nível máx." active={fullLevel}
        onPress={() => setFullLevel(value => !value)} style={styles.action} />
      <ControlButton label={repeat ? `Repetição ${repeat}` : 'Repetição desligada'}
        icon="loop" text={repeat ?? 'Repetir'} active={Boolean(repeat)} onPress={() => setPanel('repeat')} style={styles.action} />
      <ControlButton label={sequence.playing ? 'Passos: sequência tocando. Abrir o sequenciador' : 'Passos: abrir o sequenciador'}
        icon={sequence.playing ? 'waveform' : 'pads'} text="Passos" active={sequence.playing}
        onPress={() => setPanel('steps')} style={styles.action} />
    </View>
  );
  const board = (
    <View style={[styles.board, { backgroundColor: theme.background, borderColor: theme.border }]}>
      {active ? <PadGrid key={bank} bank={bank} size={gridSize} gap={PAD_GAP} assignments={bankSamples} imports={bankImports} selected={selected}
        velocityMode={fullLevel ? 'fixed' : settings.velocityMode} velocityCurve={settings.velocityCurve} haptics={settings.padHaptics}
        onTrigger={trigger} onRelease={release} onSelect={setSelected} /> : null}
    </View>
  );

  return (
    <Screen palette={palette} glowHeight={landscape ? 210 : 320}>
      <ScrollView showsVerticalScrollIndicator={false}
        onLayout={event => setViewportHeight(event.nativeEvent.layout.height)}
        onContentSizeChange={(_, nextHeight) => setContentHeight(nextHeight)}
        scrollEnabled={shouldScroll}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={[styles.content, {
          justifyContent: landscape && !shouldScroll ? 'center' : 'flex-start',
          paddingTop: insets.top + (landscape ? 6 : 10), paddingBottom: insets.bottom + 12,
          paddingLeft: insets.left + 12, paddingRight: insets.right + 12,
        }]}>
        {landscape ? (
          <View style={[styles.landscape, !settings.padsOnLeft && styles.reverse]}>
            {board}
            <View style={[styles.side, { width: sideRail }]}>
              {top}
              {monitor}
              {banks}
              {bottom}
            </View>
          </View>
        ) : (
          <View style={[styles.portrait, { width: portraitRail }]}>
            {top}
            {monitor}
            {banks}
            {board}
            {bottom}
          </View>
        )}
      </ScrollView>
      {active && panel === 'library' ? (
        <LibrarySheet visible onClose={closePanel} title={libraryTitle} heightRatio={landscape ? 0.92 : 0.84}>
          <LibraryPanel key={selectedSlot} mode="pads" compact={landscape} targets={libraryTargets}
            onPick={(track, target) => {
              assign(track, bank, target === 'free' && freePad !== null ? freePad : selected);
              closePanel();
            }} />
        </LibrarySheet>
      ) : null}
      {active && panel !== null && panel !== 'library' ? (
        <Sheet visible onClose={closePanel} title={panelTitle}
          heightRatio={landscape ? 0.92 : panel === 'steps' ? 0.62 : 0.46}>
          {panel === 'steps' ? (
            <StepsSequencer pad={selected} bank={bank} bpm={bpm} colors={activeBank} rows={bankSteps ?? {}}
              assignments={bankSamples} onPad={setSelected} onStep={step => toggleStep(step)} onStepAt={(pad, step) => toggleStep(step, pad)}
              onSample={() => openLibrary(true)}
              currentStep={sequence.currentStep} playing={sequence.playing} canPlay={Boolean(pattern)}
              playbackError={sequence.playbackError} onPlay={sequence.start} onStop={stopPads} demo={engine.kind === 'demo'} width={panelWidth} />
          ) : panel === 'repeat' ? (
            <RepeatPicker repeat={repeat} onSelect={chooseRepeat} />
          ) : (
            <TempoControls bpm={bpm} onBpm={setBpm} onTap={tap} />
          )}
        </Sheet>
      ) : null}
    </Screen>
  );
}

function PadsHeader({ bpm, onBpm, onTap, onStop, demo }: { bpm: number; onBpm: () => void; onTap: () => void; onStop?: () => void; demo: boolean }) {
  const theme = usePalette();
  const { back } = useRouter();
  return (
    <View style={styles.header}>
      <Pressable accessibilityRole="button" accessibilityLabel="Voltar aos modos" onPress={back}
        style={({ pressed }) => [styles.iconHit, { opacity: pressed ? 0.62 : 1 }]}>
        <SarauIcon name="back" color={theme.ink} size={21} />
      </Pressable>
      <Text accessibilityRole="header" style={[styles.title, { color: theme.ink }]} numberOfLines={1}>Pads</Text>
      {demo ? <DemoBadge /> : null}
      <View style={styles.spacer} />
      <Pressable accessibilityRole="button" accessibilityLabel={`Ajustar andamento, ${formatTempo(bpm)}`}
        onPress={onBpm}
        style={({ pressed }) => [styles.tempo, { borderColor: theme.border, backgroundColor: pressed ? theme.elevated : theme.surface }]}>
        <Text style={[styles.bpm, { color: theme.ink }]}>{formatTempoValue(bpm)}</Text>
        <Text style={[styles.bpmUnit, { color: theme.muted }]}>BPM</Text>
      </Pressable>
      <ControlButton label="Marcar o tempo" icon="tap" onPress={onTap} />
      <RecordButton label="pads" compact />
      {onStop ? <ControlButton label="Silenciar pads" icon="stop" onPress={onStop} /> : null}
    </View>
  );
}

function BankBar({ bank, loaded, onBank, width }: { bank: number; loaded: Set<number>; onBank: (value: number) => void; width: number }) {
  const theme = usePalette();
  const scheme = useColorScheme() === 'light' ? 'light' : 'dark';
  const rail = useRef<ComponentRef<typeof ScrollView>>(null);
  const cell = Math.max(44, (width - 16) / 8);
  const scrollable = cell * 8 + 16 > width;
  useEffect(() => {
    if (scrollable) rail.current?.scrollTo({ x: Math.max(0, (cell + 2) * bank - width / 2 + cell / 2), animated: false });
  }, [bank, cell, scrollable, width]);
  return (
    <View style={[styles.bankBed, { backgroundColor: theme.surface, borderColor: theme.border }]}>
      <ScrollView ref={rail} horizontal showsHorizontalScrollIndicator={false} scrollEnabled={scrollable}
        contentContainerStyle={styles.bankRail} accessibilityRole="tablist" accessibilityLabel="Bancos">
        {BANK_LABELS.map((letter, index) => {
          const tint = bankColors(index, scheme).lit;
          const selected = index === bank;
          return (
            <Pressable key={letter} accessibilityRole="tab" accessibilityLabel={`Banco ${letter}`}
              accessibilityState={{ selected }} onPress={() => { hapticSelection(); onBank(index); }}
              style={({ pressed }) => [styles.bank, { width: cell, backgroundColor: selected || pressed ? theme.elevated : 'transparent' }]}>
              <Text style={[styles.bankText, { color: selected ? theme.ink : theme.muted }]}>{letter}</Text>
              {selected || loaded.has(index) ? <View style={[styles.bankIndicator, {
                width: selected ? 14 : 3, backgroundColor: tint, opacity: selected ? 1 : 0.68,
              }]} /> : null}
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

function SampleMonitor({ bank, pad, sample, pending, onLibrary, onRetry }: {
  bank: number; pad: number; sample?: PadAssignment; pending?: PadImport; onLibrary: () => void; onRetry: () => void;
}) {
  const theme = usePalette();
  const loading = pending?.status === 'loading';
  const failed = pending?.status === 'failed';
  const title = sample?.name ?? pending?.track.title ?? 'Nenhum sample';
  const detail = loading ? (sample ? 'Trocando sample…' : 'Carregando sample…')
    : failed ? (sample ? 'Troca falhou. Sample anterior mantido.' : 'Falha ao carregar sample.')
    : sample?.excerpt ? 'Trecho inicial de até 8 s' : null;
  const slotLabel = `Banco ${BANK_LABELS[bank]} · Pad ${String(pad + 1).padStart(2, '0')}`;
  return (
    <View style={[styles.monitor, { backgroundColor: theme.surface, borderColor: theme.border }]}>
      {sample ? <Cover seed={sample.coverSeed} uri={sample.coverUri} size={43} /> : (
        <View style={[styles.coverEmpty, { backgroundColor: theme.elevated }]}>
          <SarauIcon name="waveform" color={theme.muted} size={19} />
        </View>
      )}
      <View accessibilityLiveRegion="polite" style={styles.monitorText}>
        <Text style={[styles.slotLabel, { color: theme.muted }]} numberOfLines={1}>{slotLabel}</Text>
        <Text style={[styles.sampleTitle, { color: theme.ink }]} numberOfLines={1}>{title}</Text>
        {detail ? <Text style={{ color: failed ? theme.danger : theme.muted, fontSize: 11 }} numberOfLines={1}>{detail}</Text> : null}
      </View>
      {loading ? <View style={styles.monitorAction}><ActivityIndicator size="small" color={theme.accent} /></View> :
        <View style={styles.monitorButtons}>
          {failed ? <ControlButton label="Tentar carregar o sample novamente" icon="refresh" onPress={onRetry} /> : null}
          <ControlButton label={sample ? `Trocar sample do pad ${pad + 1}` : `Escolher sample para o pad ${pad + 1}`}
            icon={sample ? 'library' : 'plus'} text={!sample && !failed ? 'Carregar' : undefined} onPress={onLibrary} />
        </View>}
    </View>
  );
}

function RepeatPicker({ repeat, onSelect }: {
  repeat: NoteRepeatDivision | null;
  onSelect: (value: NoteRepeatDivision | null) => void;
}) {
  const theme = usePalette();
  return (
    <ScrollView contentContainerStyle={styles.panelContent}>
      <Text style={[styles.slotLabel, { color: theme.muted }]}>Segure um pad para repetir.</Text>
      <View style={styles.repeatChoices}>{REPEATS.map(division => {
        const selected = repeat === division;
        const label = division?.replace('T', ' tercina') ?? 'Desligada';
        return (
          <Pressable key={label} accessibilityRole="radio" accessibilityLabel={label} accessibilityState={{ checked: selected }}
            onPress={() => { hapticSelection(); onSelect(division); }}
            style={({ pressed }) => [styles.repeatChoice, {
              backgroundColor: selected ? theme.accentSoft : pressed ? theme.surface : theme.elevated,
              borderColor: selected ? theme.accent : theme.border,
            }]}>
            <Text style={[styles.repeatLabel, { color: theme.ink }]}>{label}</Text>
          </Pressable>
        );
      })}</View>
    </ScrollView>
  );
}

function TempoControls({ bpm, onBpm, onTap }: { bpm: number; onBpm: (bpm: number) => void; onTap: () => void }) {
  const theme = usePalette();
  const tempo = formatTempo(bpm);
  return (
    <ScrollView contentContainerStyle={styles.panelContent}>
      <Text style={[styles.tempoValue, { color: theme.ink }]}>{tempo}</Text>
      <Fader label="Andamento" value={bpm} min={TEMPO_MIN} max={TEMPO_MAX} valueText={tempo} orientation="horizontal"
        color={theme.accent} onChange={onBpm} />
      <View style={styles.tempoActions}>
        <ControlButton label="Diminuir um BPM" text="−1" disabled={bpm <= TEMPO_MIN} onPress={() => onBpm(bpm - 1)} />
        <ControlButton label="Aumentar um BPM" text="+1" disabled={bpm >= TEMPO_MAX} onPress={() => onBpm(bpm + 1)} />
        <ControlButton label="Marcar o tempo" text="Marcar tempo" icon="tap" onPress={onTap} style={styles.action} />
      </View>
      <Text style={[styles.slotLabel, { color: theme.muted }]}>O mesmo andamento vale para Instrumentos, Estúdio e Código.</Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { flexGrow: 1, alignItems: 'center', width: '100%' },
  portrait: { alignItems: 'center', gap: 8 },
  landscape: { flexDirection: 'row', gap: 14, alignItems: 'center' },
  reverse: { flexDirection: 'row-reverse' },
  side: { gap: 10 },
  header: { flexDirection: 'row', alignItems: 'center', minHeight: 44, width: '100%', gap: 4 },
  iconHit: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  title: { fontSize: 22, fontWeight: '700', letterSpacing: -0.7, includeFontPadding: false, flexShrink: 1 },
  spacer: { flex: 1, minWidth: 0 },
  tempo: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 8, borderWidth: StyleSheet.hairlineWidth, borderRadius: 9 },
  bpm: { fontSize: 17, fontWeight: '700', letterSpacing: -0.3, fontVariant: ['tabular-nums'], includeFontPadding: false },
  bpmUnit: { fontSize: 10, fontWeight: '600' },
  board: { padding: BOARD_PADDING, borderRadius: 16, borderCurve: 'continuous', borderWidth: StyleSheet.hairlineWidth },
  bankBed: { minHeight: 47, borderRadius: 11, borderCurve: 'continuous', borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden', width: '100%' },
  bankRail: { paddingHorizontal: 1, gap: 2, minHeight: 46 },
  bank: { alignItems: 'center', justifyContent: 'center', borderRadius: 8, minHeight: 44, position: 'relative' },
  bankText: { fontSize: 13, fontWeight: '700', fontVariant: ['tabular-nums'] },
  bankIndicator: { position: 'absolute', bottom: 5, height: 2, borderRadius: 1 },
  actions: { width: '100%', flexDirection: 'row', gap: 6 },
  action: { flex: 1, paddingHorizontal: 4 },
  monitor: { minHeight: 64, width: '100%', flexDirection: 'row', alignItems: 'center', gap: 8,
    padding: 8, borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, borderCurve: 'continuous' },
  monitorText: { flex: 1, minWidth: 0, gap: 2 },
  monitorAction: { width: 44, alignItems: 'center', justifyContent: 'center' },
  monitorButtons: { flexDirection: 'row', gap: 4 },
  coverEmpty: { width: 43, height: 43, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  slotLabel: { fontSize: 11, fontWeight: '600', includeFontPadding: false },
  sampleTitle: { fontSize: 15, fontWeight: '700', letterSpacing: -0.2 },
  panelContent: { padding: 12, gap: 10 },
  repeatChoices: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  repeatChoice: { flexGrow: 1, flexBasis: '31%', minHeight: 44, paddingHorizontal: 6, paddingVertical: 4,
    borderRadius: 9, borderCurve: 'continuous', borderWidth: StyleSheet.hairlineWidth, alignItems: 'center', justifyContent: 'center' },
  repeatLabel: { fontSize: 13, fontWeight: '700', fontVariant: ['tabular-nums'], textAlign: 'center' },
  tempoValue: { fontSize: 25, fontWeight: '700', fontVariant: ['tabular-nums'] },
  tempoActions: { flexDirection: 'row', gap: 6 },
});
