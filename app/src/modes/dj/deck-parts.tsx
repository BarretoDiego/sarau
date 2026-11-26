import { memo, useCallback, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useDeckMotion, useEngine, useEngineState } from '../../engine';
import type { DeckIndex, DeckSnapshot, HotCueIndex } from '../../engine/types';
import { useSettings } from '../../config/settings';
import type { ArtworkPalette } from '../../vendor/vitrola/artwork-palette';
import { alpha } from '../../vendor/vitrola/ambient';
import { hapticMedium } from '../../vendor/vitrola/haptics';
import { usePalette } from '../../vendor/vitrola/primitives';
import { formatBpm, formatDuration, formatSignedPercent } from '../../ui/format';
import { syncRefusal } from './sync-notice';
import { ControlButton, Fader } from '../../ui/controls';
import { Platter } from '../../ui/platter';
import { SarauIcon } from '../../ui/icons';
import { ScrollingWaveform, WaveformOverview } from '../../ui/waveform';
import type { MixerState } from './mixer-state';

export const DECK_NAMES = ['A', 'B', 'C', 'D'] as const;

type DeckInfo = Pick<DeckSnapshot, 'loaded' | 'title' | 'artist' | 'coverSeed' | 'coverUrl' | 'loadStatus' | 'pendingTitle' | 'loadError' | 'bpm' | 'effectiveBpm' | 'key' | 'tempoRatio' | 'keylock' | 'playing' | 'loop' | 'hotCues' | 'durationSecs' | 'pfl' | 'peaks' | 'synced' | 'ended'>;

const EMPTY: DeckInfo = { loaded: false, title: '', bpm: 0, effectiveBpm: 0, key: '', tempoRatio: 1, keylock: true, playing: false, loop: null, hotCues: Array(8).fill(null), durationSecs: 0, pfl: false };

function pickInfo(d: DeckSnapshot | undefined): DeckInfo {
  if (!d) return EMPTY;
  return { loaded: d.loaded, title: d.title, artist: d.artist, coverSeed: d.coverSeed, coverUrl: d.coverUrl, loadStatus: d.loadStatus, pendingTitle: d.pendingTitle, loadError: d.loadError,
    bpm: d.bpm, effectiveBpm: d.effectiveBpm, key: d.key, tempoRatio: d.tempoRatio,
    keylock: d.keylock, playing: d.playing, loop: d.loop, hotCues: d.hotCues, durationSecs: d.durationSecs, pfl: d.pfl, peaks: d.peaks,
    synced: Boolean(d.synced), ended: Boolean(d.ended) };
}

function sameInfo(a: DeckInfo, b: DeckInfo) {
  return a.loaded === b.loaded && a.title === b.title && a.artist === b.artist && a.key === b.key
    && a.coverSeed === b.coverSeed && a.coverUrl === b.coverUrl && a.loadStatus === b.loadStatus && a.playing === b.playing && a.keylock === b.keylock
    && a.pendingTitle === b.pendingTitle && a.loadError === b.loadError && a.synced === b.synced && a.ended === b.ended
    && a.bpm === b.bpm && Math.abs(a.effectiveBpm - b.effectiveBpm) < 0.05 && a.tempoRatio === b.tempoRatio && a.pfl === b.pfl && a.peaks === b.peaks
    && a.loop?.active === b.loop?.active && a.loop?.startSecs === b.loop?.startSecs && a.loop?.beats === b.loop?.beats
    && a.hotCues.every((cue, i) => cue === b.hotCues[i]);
}

/** Avisos curtos por deck (ex.: SYNC recusado), mostrados na linha de status do cabeçalho. */
const notices = new Map<number, string>();
const noticeListeners = new Set<() => void>();
const noticeTimers = new Map<number, ReturnType<typeof setTimeout>>();

export function showDeckNotice(deck: DeckIndex, text: string, ms = 5000) {
  notices.set(deck, text);
  clearTimeout(noticeTimers.get(deck));
  noticeTimers.set(deck, setTimeout(() => {
    notices.delete(deck);
    noticeListeners.forEach(listener => listener());
  }, ms));
  noticeListeners.forEach(listener => listener());
}

function useDeckNotice(deck: DeckIndex): string | undefined {
  const [notice, setNotice] = useState(() => notices.get(deck));
  useEffect(() => {
    const update = () => setNotice(notices.get(deck));
    noticeListeners.add(update);
    update();
    return () => { noticeListeners.delete(update); };
  }, [deck]);
  return notice;
}

/** Estado "lento" do deck (re-render só quando muda). */
export function useDeckInfo(deck: DeckIndex): DeckInfo {
  return useEngineState(snapshot => pickInfo(snapshot.decks[deck]), 10, sameInfo);
}

/** Tempo restante com re-render a 4 Hz, isolado para não redesenhar o deck inteiro. */
export const RemainingTime = memo(function RemainingTime({ deck, color }: { deck: DeckIndex; color: string }) {
  const remaining = useEngineState(s => Math.max(0, Math.ceil((s.decks[deck]?.durationSecs ?? 0) - (s.decks[deck]?.positionSecs ?? 0))), 4);
  return <Text style={[styles.mono, { color }]} numberOfLines={1} maxFontSizeMultiplier={1.45}>-{formatDuration(remaining)}</Text>;
});

export function deckA11y(name: string, info: DeckInfo) {
  if (!info.loaded) return `Deck ${name}, vazio`;
  const state = info.playing ? 'tocando' : info.ended ? 'no fim da faixa' : 'parado';
  return `Deck ${name}, ${info.title}${info.artist ? `, ${info.artist}` : ''}${info.effectiveBpm > 0 ? `, ${formatBpm(info.effectiveBpm)}` : ''}${info.key ? `, tom ${info.key}` : ''}${info.synced ? ', em SYNC' : ''}, ${state}`;
}

export const DeckHeader = memo(function DeckHeader({ deck, palette, align = 'left', compact, onLoad, onRetry }: {
  deck: DeckIndex;
  palette: ArtworkPalette;
  align?: 'left' | 'right';
  compact?: boolean;
  onLoad?: () => void;
  /** Repete o último pedido de carga deste deck (mostrado quando ele falhou). */
  onRetry?: () => void;
}) {
  const theme = usePalette();
  const info = useDeckInfo(deck);
  const notice = useDeckNotice(deck);
  const name = DECK_NAMES[deck];
  const loading = info.loadStatus === 'loading';
  const failed = info.loadStatus === 'failed';
  const pending = info.pendingTitle;
  // Deck vazio: mostra a faixa pedida (carregando ou que falhou), não "Escolher faixa".
  const title = info.loaded ? info.title : pending ?? (onLoad ? 'Escolher faixa' : 'Sem faixa');
  const reason = info.loadError ?? 'Falha ao carregar';
  const loadMessage = loading ? (info.loaded && pending ? `Carregando «${pending}»…` : 'Carregando faixa…')
    : failed ? (info.loaded && pending ? `${reason}: «${pending}»` : reason) : null;
  const statusText = loadMessage ?? notice ?? (info.loaded && info.ended && !info.playing ? 'Fim da faixa' : null);
  const statusDanger = failed || !loadMessage && Boolean(notice);
  const bpm = info.effectiveBpm > 0 ? formatBpm(info.effectiveBpm) : null;
  const badge = (
    <View style={[styles.deckBadge, {
      backgroundColor: info.playing ? palette.accent : alpha(palette.accent, 0.13),
      borderColor: alpha(palette.accent, 0.34),
    }]}>
      <Text style={[styles.deckLetter, { color: info.playing ? palette.accentInk : palette.accent }]} maxFontSizeMultiplier={1.25}>{name}</Text>
    </View>
  );
  const readouts = info.loaded ? (
    <View style={[styles.metadata, compact && styles.compactMetadata]}>
      {bpm ? <Text style={[styles.mono, { color: palette.accent }]} numberOfLines={1} maxFontSizeMultiplier={1.45}>{bpm}</Text> : null}
      {info.key ? <Text style={[styles.key, { color: theme.muted }]} numberOfLines={1} maxFontSizeMultiplier={1.45}>{info.key}</Text> : null}
      <RemainingTime deck={deck} color={theme.muted} />
    </View>
  ) : null;
  const status = statusText ? (
    <Text accessibilityLiveRegion="polite" numberOfLines={1} maxFontSizeMultiplier={1.45}
      style={[styles.artist, { color: statusDanger ? theme.danger : theme.muted, textAlign: align }]}>{statusText}</Text>
  ) : null;
  const label = info.loaded ? deckA11y(name, info) : pending ? `Deck ${name}, ${pending}` : `Escolher faixa para o deck ${name}`;
  const accessibilityLabel = statusText ? `${label}. ${statusText}` : label;
  const alignment = align === 'right' && styles.headerRight;
  const content = (
    <>
      {badge}
      <View style={styles.trackInfo}>
        <Text style={[styles.trackTitle, { color: info.loaded ? theme.ink : pending ? theme.ink : theme.muted, textAlign: align }]}
          numberOfLines={1} maxFontSizeMultiplier={1.65}>
          {title}
        </Text>
        {status ?? (compact ? readouts : info.artist && info.loaded ? (
          <Text style={[styles.artist, { color: theme.muted, textAlign: align }]} numberOfLines={1} maxFontSizeMultiplier={1.45}>{info.artist}</Text>
        ) : null)}
      </View>
      {compact ? null : readouts}
      {onLoad ? <SarauIcon name={loading || info.loaded || failed ? 'library' : 'plus'} color={palette.accent} size={16} /> : null}
    </>
  );
  const header = onLoad ? (
    <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel}
      accessibilityHint={info.loaded || failed ? 'Abre a biblioteca para escolher outra faixa para este deck.' : undefined}
      accessibilityState={{ busy: loading }} onPress={onLoad}
      style={({ pressed }) => [styles.header, alignment, pressed && { backgroundColor: alpha(palette.accent, 0.08) }]}>
      {content}
    </Pressable>
  ) : (
    <View accessible accessibilityLabel={accessibilityLabel} style={[styles.header, alignment]}>
      {content}
    </View>
  );
  if (!(failed && onRetry)) return header;
  return (
    <View style={[styles.headerRow, alignment]}>
      {header}
      <ControlButton label={`Tentar carregar de novo${pending ? ` «${pending}»` : ''} no deck ${name}`} icon="refresh"
        text={compact ? undefined : 'Tentar de novo'} color={palette.accent} onPress={onRetry} />
    </View>
  );
});

export const DeckWaveform = memo(function DeckWaveform({ deck, palette, height, pxPerSec }: { deck: DeckIndex; palette: ArtworkPalette; height: number; pxPerSec?: number }) {
  const info = useDeckInfo(deck);
  const motion = useDeckMotion(deck);
  return <ScrollingWaveform deck={deck} loaded={info.loaded} peaks={info.peaks} position={motion.position} height={height} pxPerSec={pxPerSec} accent={palette.accent}
    label={`Forma de onda do deck ${DECK_NAMES[deck]}`} loop={info.loop?.active ? info.loop : null} cues={info.hotCues}
    ended={info.loaded && Boolean(info.ended) && !info.playing} />;
});

export const DeckOverview = memo(function DeckOverview({ deck, palette, height }: { deck: DeckIndex; palette: ArtworkPalette; height: number }) {
  const info = useDeckInfo(deck);
  const motion = useDeckMotion(deck);
  return <WaveformOverview peaks={info.peaks} position={motion.position} duration={motion.duration} height={height} accent={palette.accent} label={`Visão geral do deck ${DECK_NAMES[deck]}`} />;
});

export const DeckPlatter = memo(function DeckPlatter({ deck, palette, size }: { deck: DeckIndex; palette: ArtworkPalette; size: number }) {
  const info = useDeckInfo(deck);
  const motion = useDeckMotion(deck);
  return <Platter deck={deck} motion={motion} size={size} loaded={info.loaded} coverSeed={info.loaded ? info.coverSeed ?? `deck-${deck}` : undefined} coverUri={info.coverUrl} accent={palette.accent}
    label={`Prato do deck ${DECK_NAMES[deck]}`} />;
});

/** Deck que o SYNC segue: o outro que toca, senão o outro carregado (mesma regra do motor). */
function syncLeader(decks: DeckSnapshot[], deck: DeckIndex): DeckSnapshot | undefined {
  const candidates = decks.filter((d, i) => i !== deck && d.loaded && d.effectiveBpm > 0);
  return candidates.find(d => d.playing) ?? candidates[0];
}

export const DeckTransport = memo(function DeckTransport({ deck, palette, compact }: { deck: DeckIndex; palette: ArtworkPalette; compact?: boolean }) {
  const engine = useEngine();
  const info = useDeckInfo(deck);
  const { settings } = useSettings();
  const name = DECK_NAMES[deck];
  const canSync = useEngineState(s => s.decks.some((candidate, index) => index !== deck && candidate.loaded && candidate.bpm > 0), 8);
  const synced = Boolean(info.synced);
  const toggleSync = () => {
    // SYNC ligado: tocar de novo desliga e mantém o andamento atual.
    if (synced) {
      engine.setTempo(deck, info.tempoRatio);
      return;
    }
    const leader = syncLeader(engine.getSnapshot().decks, deck);
    if (!leader) return;
    const refusal = syncRefusal(info.bpm, leader.effectiveBpm, settings.pitchRange);
    if (refusal) {
      hapticMedium();
      showDeckNotice(deck, refusal);
      return;
    }
    engine.sync(deck, settings.pitchRange);
  };
  const playLabel = info.playing ? `Pausar deck ${name}` : info.ended ? `Tocar o deck ${name} do início` : `Tocar deck ${name}`;
  return (
    <View style={[styles.row, compact && styles.compactRow]}>
      <ControlButton label={`Cue do deck ${name}`} text="CUE" onPress={() => engine.cue(deck)} disabled={!info.loaded} style={compact && styles.compactButton} />
      <ControlButton label={playLabel} icon={info.playing ? 'pause' : 'play'} active={info.playing} primary={!info.playing}
        color={palette.accent} inkOn={palette.accentInk} onPress={() => (info.playing ? engine.pause(deck) : engine.play(deck))} disabled={!info.loaded} style={compact && styles.compactButton} />
      <ControlButton label={synced ? `Desligar SYNC do deck ${name}` : `Sincronizar deck ${name}`} text="SYNC" onPress={toggleSync}
        active={synced} color={palette.accent} inkOn={palette.accentInk}
        disabled={!synced && (!info.loaded || !(info.bpm > 0) || !canSync)} style={compact && styles.compactButton} />
      {compact ? null : <ControlButton label={`Keylock do deck ${name}`} icon="lock" active={info.keylock} color={palette.accent} inkOn={palette.accentInk}
        onPress={() => engine.setKeylock(deck, !info.keylock)} disabled={!info.loaded} />}
    </View>
  );
});

/**
 * Hot cues 1–4 direto no deck (sem abrir "Controles"): toque marca ou salta, toque longo apaga.
 * `grid` (2×2, ao lado do prato em paisagem) ou `row` (faixa horizontal). "Mais" abre os 8 cues.
 */
export const CompactHotCues = memo(function CompactHotCues({ deck, palette, layout = 'row', onMore }: {
  deck: DeckIndex;
  palette: ArtworkPalette;
  layout?: 'row' | 'grid';
  onMore?: () => void;
}) {
  const engine = useEngine();
  const info = useDeckInfo(deck);
  const name = DECK_NAMES[deck];
  const cues = Array.from({ length: 4 }, (_, i) => {
    const index = i as HotCueIndex;
    const time = info.hotCues[i];
    const set = time != null;
    return (
      <ControlButton key={i} text={String(i + 1)} active={set} color={palette.accent} inkOn={palette.accentInk}
        label={set ? `Tocar hot cue ${i + 1} do deck ${name}, ${formatDuration(time)}. Toque longo apaga` : `Marcar hot cue ${i + 1} do deck ${name}`}
        disabled={!info.loaded} style={styles.miniCue}
        onPress={() => (set ? engine.jumpHotCue(deck, index) : engine.setHotCue(deck, index))}
        onLongPress={set ? () => { hapticMedium(); engine.clearHotCue(deck, index); } : undefined} />
    );
  });
  const more = onMore ? (
    <ControlButton label={`Todos os hot cues e loops do deck ${name}`} icon="chevronRight" onPress={onMore}
      style={layout === 'grid' ? styles.miniCueWide : styles.miniCue} />
  ) : null;
  return layout === 'grid' ? (
    <View style={styles.cueGridColumn}>
      <View style={styles.cueGrid}>{cues}</View>
      {more}
    </View>
  ) : (
    <View style={styles.cueRow}>{cues}{more}</View>
  );
});

export const HotCues = memo(function HotCues({ deck, palette, count = 8 }: { deck: DeckIndex; palette: ArtworkPalette; count?: 4 | 8 }) {
  const engine = useEngine();
  const info = useDeckInfo(deck);
  const name = DECK_NAMES[deck];
  const [eraseDeck, setEraseDeck] = useState<DeckIndex | null>(null);
  const hasCue = info.hotCues.slice(0, count).some(cue => cue != null);
  const erasing = hasCue && eraseDeck === deck;
  const erase = (index: HotCueIndex) => {
    hapticMedium();
    engine.clearHotCue(deck, index);
    setEraseDeck(null);
  };
  return (
    <View style={styles.cues}>
      {Array.from({ length: count }, (_, i) => {
        const index = i as HotCueIndex;
        const time = info.hotCues[i];
        const set = time != null;
        const action = erasing ? 'Apagar hot cue' : set ? 'Tocar hot cue' : 'Marcar hot cue';
        return (
          <ControlButton key={i} label={`${action} ${i + 1} do deck ${name}${set ? `, ${formatDuration(time)}` : ', vazio'}`}
            text={String(i + 1)} active={set} color={palette.accent} inkOn={palette.accentInk}
            disabled={!info.loaded || erasing && !set} style={styles.cue}
            onPress={() => {
              if (erasing) erase(index);
              else if (set) engine.jumpHotCue(deck, index);
              else engine.setHotCue(deck, index);
            }}
            onLongPress={set ? () => erase(index) : undefined} />
        );
      })}
      {hasCue ? <ControlButton label={erasing ? 'Cancelar remoção de hot cue' : 'Escolher hot cue para apagar'}
        icon={erasing ? 'close' : 'trash'} text={erasing ? 'Cancelar' : 'Apagar'} active={erasing}
        onPress={() => setEraseDeck(erasing ? null : deck)} /> : null}
    </View>
  );
});

const LOOP_SIZES = [0.5, 1, 2, 4, 8, 16, 32];

export const LoopControls = memo(function LoopControls({ deck, palette, size, onSizeChange }: {
  deck: DeckIndex;
  palette: ArtworkPalette;
  size: number;
  onSizeChange: (size: number) => void;
}) {
  const engine = useEngine();
  const info = useDeckInfo(deck);
  const name = DECK_NAMES[deck];
  const active = Boolean(info.loop?.active);
  const sizeIndex = LOOP_SIZES.indexOf(size);
  const resize = useCallback((dir: -1 | 1) => {
    const next = LOOP_SIZES[sizeIndex + dir];
    if (next === undefined) return;
    onSizeChange(next);
    if (active) engine.loopBeats(deck, next);
  }, [engine, deck, sizeIndex, active, onSizeChange]);
  return (
    <View style={styles.row}>
      <ControlButton label={`${active ? 'Sair do loop de' : 'Ativar loop de'} ${size} batidas no deck ${name}`} icon="loop" text={size < 1 ? '½' : String(size)} active={active}
        color={palette.accent} inkOn={palette.accentInk} disabled={!info.loaded}
        onPress={() => (active ? engine.loopExit(deck) : engine.loopBeats(deck, size))} />
      <ControlButton label="Metade do loop" text="½×" onPress={() => resize(-1)} disabled={!info.loaded || sizeIndex === 0} />
      <ControlButton label="Dobro do loop" text="2×" onPress={() => resize(1)} disabled={!info.loaded || sizeIndex === LOOP_SIZES.length - 1} />
      <ControlButton label={`Pular 4 batidas para trás no deck ${name}`} text="◀4" onPress={() => engine.beatJump(deck, -4)} disabled={!info.loaded} />
      <ControlButton label={`Pular 4 batidas para frente no deck ${name}`} text="4▶" onPress={() => engine.beatJump(deck, 4)} disabled={!info.loaded} />
    </View>
  );
});

export function useDjFaderOptions(step: number) {
  const { settings } = useSettings();
  return { haptics: settings.djSliderHaptics, snapStep: settings.djSliderSnap ? step : undefined };
}

/** Fader de pitch (± faixa configurável). "+" embaixo, como nos CDJs. */
export const PitchFader = memo(function PitchFader({ deck, range = 0.08, length, color, horizontal }: {
  deck: DeckIndex; range?: number; length?: number; color?: string; horizontal?: boolean;
}) {
  const engine = useEngine();
  const theme = usePalette();
  const info = useDeckInfo(deck);
  const faderOptions = useDjFaderOptions(0.001);
  const pct = (info.tempoRatio - 1) * 100;
  const direction = horizontal ? 1 : -1;
  const position = Math.max(-range, Math.min(range, direction * (info.tempoRatio - 1)));
  return (
    <View style={[styles.pitch, horizontal && styles.pitchHorizontal]}>
      {horizontal ? (
        <View style={styles.pitchReadout}>
          <Text style={[styles.railLabel, { color: theme.ink }]}>Pitch</Text>
          <PitchText pct={pct} />
        </View>
      ) : <Text style={[styles.railLabel, { color: theme.muted }]} maxFontSizeMultiplier={1.25}>Pitch</Text>}
      <Fader label={`Pitch do deck ${DECK_NAMES[deck]}`} value={position} min={-range} max={range} center length={length}
        {...faderOptions}
        valueText={formatSignedPercent(pct)} onChange={v => engine.setTempo(deck, 1 + direction * v)}
        color={color} orientation={horizontal ? 'horizontal' : 'vertical'} thickness={44} />
      {horizontal ? null : <PitchText pct={pct} />}
    </View>
  );
});

export const DeckKeylock = memo(function DeckKeylock({ deck, palette }: { deck: DeckIndex; palette: ArtworkPalette }) {
  const engine = useEngine();
  const info = useDeckInfo(deck);
  return <ControlButton label={`Manter tonalidade no deck ${DECK_NAMES[deck]}`} text="Manter tonalidade" icon="lock"
    active={info.keylock} color={palette.accent} inkOn={palette.accentInk} disabled={!info.loaded}
    onPress={() => engine.setKeylock(deck, !info.keylock)} />;
});

function PitchText({ pct }: { pct: number }) {
  const theme = usePalette();
  return <Text style={[styles.mono, { color: theme.muted, fontSize: 11 }]}>{formatSignedPercent(pct)}</Text>;
}

export const ChannelFader = memo(function ChannelFader({ deck, mixer, palette, length = 110 }: { deck: DeckIndex; mixer: MixerState; palette: ArtworkPalette; length?: number }) {
  const theme = usePalette();
  const name = DECK_NAMES[deck];
  const faderOptions = useDjFaderOptions(0.05);
  return (
    <View style={styles.channel}>
      <Text style={[styles.railLabel, { color: theme.muted }]} maxFontSizeMultiplier={1.25}>Volume</Text>
      <Fader label={`Volume do canal ${name}`} value={mixer.fader[deck]} onChange={v => mixer.setFader(deck, v)}
        length={length} color={palette.accent} thickness={44} {...faderOptions} />
      <DeckMonitor deck={deck} palette={palette} />
    </View>
  );
});

export const DeckMonitor = memo(function DeckMonitor({ deck, palette, text }: { deck: DeckIndex; palette: ArtworkPalette; text?: string }) {
  const info = useDeckInfo(deck);
  const engine = useEngine();
  const { settings } = useSettings();
  const enabled = info.loaded && settings.cueRouting !== 'masterOnly';
  return <ControlButton label={`Pré-escuta (PFL) do canal ${DECK_NAMES[deck]}`} icon="headphones" text={text}
    active={enabled && info.pfl} disabled={!enabled}
    color={palette.accent} inkOn={palette.accentInk} onPress={() => engine.setPfl(deck, !info.pfl)} />;
});

const styles = StyleSheet.create({
  header: { flexDirection: 'row', alignItems: 'center', gap: 7, minWidth: 0, minHeight: 44, flexGrow: 1, flexBasis: 0, borderRadius: 7 },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: 4, minWidth: 0 },
  headerRight: { flexDirection: 'row-reverse' },
  deckBadge: { width: 25, height: 25, borderRadius: 7, borderWidth: StyleSheet.hairlineWidth, alignItems: 'center', justifyContent: 'center' },
  deckLetter: { fontSize: 12, fontWeight: '800', includeFontPadding: false },
  trackInfo: { flex: 1, minWidth: 0, gap: 3 },
  metadata: { flexDirection: 'row', alignItems: 'baseline', columnGap: 9 },
  compactMetadata: { flexWrap: 'wrap', columnGap: 5 },
  trackTitle: { fontSize: 14, fontWeight: '700', letterSpacing: -0.2, includeFontPadding: false },
  artist: { fontSize: 11, includeFontPadding: false },
  key: { fontWeight: '500', fontSize: 10, fontVariant: ['tabular-nums'], includeFontPadding: false },
  mono: { fontVariant: ['tabular-nums'], fontWeight: '600', fontSize: 11, includeFontPadding: false },
  row: { flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
  compactRow: { gap: 2, justifyContent: 'center' },
  compactButton: { minWidth: 44, paddingHorizontal: 5 },
  cues: { flexDirection: 'row', gap: 5, flexWrap: 'wrap' },
  cue: { minWidth: 44, paddingHorizontal: 6 },
  miniCue: { minWidth: 44, width: 44, paddingHorizontal: 0 },
  miniCueWide: { width: 94, paddingHorizontal: 0 },
  cueGridColumn: { gap: 6, alignItems: 'center' },
  cueGrid: { width: 94, flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  cueRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  pitch: { alignItems: 'center', gap: 4 },
  pitchHorizontal: { width: '100%', alignItems: 'stretch' },
  pitchReadout: { flexDirection: 'row', justifyContent: 'space-between', paddingHorizontal: 6 },
  railLabel: { fontSize: 10, lineHeight: 12, fontWeight: '600', includeFontPadding: false },
  eq: { alignItems: 'center', gap: 4 },
  channel: { alignItems: 'center', gap: 6 },
});
