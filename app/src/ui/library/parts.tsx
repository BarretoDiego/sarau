import { memo, useEffect, type ReactNode } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withRepeat, withTiming } from 'react-native-reanimated';
import { countsLine, isPlayable, packByline, trackA11yLabel, trackMetaParts, typeBadge } from '../../library/browser-model';
import type { LibraryCollection, LibraryTrack } from '../../library/types';
import { usePalette } from '../../vendor/vitrola/primitives';
import { Cover } from '../cover';
import { SarauIcon, type SarauIconName } from '../icons';

export type PickTarget = { id: string; label: string; accessibilityLabel: string; color?: string };
export type PreviewStatus = 'idle' | 'loading' | 'playing';

type Theme = ReturnType<typeof usePalette>;
const COVER = 44;

/** Botão de chip (filtros, abas internas). Sempre ≥ 44 pt de altura. */
export function Chip({ label, selected, onPress, count, role = 'button', accessibilityLabel, icon }: {
  label: string; selected: boolean; onPress: () => void; count?: string; role?: 'button' | 'tab' | 'radio';
  accessibilityLabel?: string; icon?: SarauIconName;
}) {
  const theme = usePalette();
  return (
    <Pressable accessibilityRole={role} accessibilityState={{ selected }} onPress={onPress}
      accessibilityLabel={accessibilityLabel ?? (count ? `${label}, ${count}` : label)}
      style={({ pressed }) => [styles.chip, {
        backgroundColor: selected ? theme.accent : theme.elevated, borderColor: selected ? theme.accent : theme.border,
        opacity: pressed ? 0.72 : 1,
      }]}>
      {icon ? <SarauIcon name={icon} size={15} color={selected ? theme.accentInk : theme.muted} /> : null}
      <Text style={[styles.chipText, { color: selected ? theme.accentInk : theme.ink }]} numberOfLines={1}>{label}</Text>
      {count ? <Text style={[styles.chipCount, { color: selected ? theme.accentInk : theme.muted }]}>{count}</Text> : null}
    </Pressable>
  );
}

export function ChipRow({ children, label }: { children: ReactNode; label: string }) {
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled"
      accessibilityLabel={label} contentContainerStyle={styles.chipRow} style={styles.chipScroll}>
      {children}
    </ScrollView>
  );
}

export function SearchField({ value, onChange, placeholder, label }: { value: string; onChange: (text: string) => void; placeholder: string; label: string }) {
  const theme = usePalette();
  return (
    <View style={[styles.search, { backgroundColor: theme.elevated, borderColor: theme.border }]}>
      <SarauIcon name="search" color={theme.muted} size={17} />
      <TextInput value={value} onChangeText={onChange} placeholder={placeholder} placeholderTextColor={theme.muted}
        accessibilityLabel={label} style={[styles.input, { color: theme.ink }]} returnKeyType="search" autoCorrect={false}
        autoCapitalize="none" clearButtonMode="never" />
      {value ? (
        <Pressable accessibilityRole="button" accessibilityLabel="Limpar busca" style={styles.clear} onPress={() => onChange('')}>
          <SarauIcon name="close" size={16} color={theme.muted} />
        </Pressable>
      ) : null}
    </View>
  );
}

export function ActionButton({ label, icon, onPress, primary, accessibilityLabel, disabled }: {
  label: string; icon?: SarauIconName; onPress: () => void; primary?: boolean; accessibilityLabel?: string; disabled?: boolean;
}) {
  const theme = usePalette();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? label} accessibilityState={{ disabled }}
      disabled={disabled} onPress={onPress}
      style={({ pressed }) => [styles.action, {
        backgroundColor: primary ? theme.accent : theme.elevated, borderColor: primary ? theme.accent : theme.border,
        opacity: disabled ? 0.45 : pressed ? 0.72 : 1,
      }]}>
      {icon ? <SarauIcon name={icon} size={17} color={primary ? theme.accentInk : theme.accent} /> : null}
      <Text style={[styles.actionText, { color: primary ? theme.accentInk : theme.ink }]}>{label}</Text>
    </Pressable>
  );
}

/** Estado vazio / erro / convite (título, mensagem, ações). */
export function StatusBlock({ icon, title, message, children, loading }: {
  icon?: SarauIconName; title?: string; message: string; children?: ReactNode; loading?: boolean;
}) {
  const theme = usePalette();
  return (
    <View style={styles.status}>
      {loading ? <ActivityIndicator color={theme.accent} accessible={false} /> : icon ? (
        <View style={[styles.statusIcon, { backgroundColor: theme.accentSoft }]}><SarauIcon name={icon} size={24} color={theme.accent} /></View>
      ) : null}
      {title ? <Text accessibilityRole="header" style={[styles.statusTitle, { color: theme.ink }]}>{title}</Text> : null}
      <Text accessibilityLiveRegion="polite" style={[styles.statusText, { color: theme.muted }]}>{message}</Text>
      {children ? <View style={styles.statusActions}>{children}</View> : null}
    </View>
  );
}

/**
 * Erro de carga de uma fonte. Falha passageira (servidor ocupado, tempo esgotado) mostra
 * "Reconectando" com a nova tentativa automática em curso; o botão continua disponível.
 */
export function LoadError({ service, error, retrying, onRetry, title }: {
  service: string; error: string; retrying?: boolean; onRetry: () => void; title?: string;
}) {
  return (
    <StatusBlock icon={retrying ? undefined : 'warning'} loading={retrying}
      title={retrying ? `Reconectando ao ${service}` : title ?? `${service} indisponível`}
      message={retrying ? `${error} Tentando de novo sozinho…` : error}>
      <ActionButton label={retrying ? 'Tentar agora' : 'Tentar de novo'} icon="refresh" onPress={onRetry} />
    </StatusBlock>
  );
}

/** Esqueleto de linhas enquanto carrega (pulsa só sem "Reduzir movimento"). */
export function SkeletonRows({ count = 6, label = 'Carregando' }: { count?: number; label?: string }) {
  const theme = usePalette();
  const reduced = useReducedMotion();
  const pulse = useSharedValue(1);
  useEffect(() => {
    if (!reduced) pulse.value = withRepeat(withTiming(0.45, { duration: 750 }), -1, true);
  }, [reduced, pulse]);
  const animated = useAnimatedStyle(() => ({ opacity: pulse.value }));
  return (
    <View accessible accessibilityRole="progressbar" accessibilityLabel={label} accessibilityState={{ busy: true }}>
      {Array.from({ length: count }, (_, index) => (
        <Animated.View key={index} style={[styles.row, { borderBottomColor: theme.border }, animated]}>
          <View style={[styles.skeletonCover, { backgroundColor: theme.elevated }]} />
          <View style={styles.rowText}>
            <View style={[styles.skeletonLine, { backgroundColor: theme.elevated, width: `${62 - (index % 3) * 12}%` }]} />
            <View style={[styles.skeletonLine, styles.skeletonMeta, { backgroundColor: theme.elevated, width: `${40 + (index % 2) * 14}%` }]} />
          </View>
        </Animated.View>
      ))}
    </View>
  );
}

export function SectionHeader({ title, detail, action }: { title: string; detail?: string; action?: ReactNode }) {
  const theme = usePalette();
  return (
    <View style={styles.sectionHeader}>
      <View style={styles.sectionTitleBox}>
        <Text accessibilityRole="header" style={[styles.sectionTitle, { color: theme.ink }]}>{title}</Text>
        {detail ? <Text style={[styles.sectionDetail, { color: theme.muted }]}>{detail}</Text> : null}
      </View>
      {action}
    </View>
  );
}

export function TextLink({ label, onPress, accessibilityLabel }: { label: string; onPress: () => void; accessibilityLabel?: string }) {
  const theme = usePalette();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? label} onPress={onPress}
      style={({ pressed }) => [styles.link, { opacity: pressed ? 0.6 : 1 }]}>
      <Text style={[styles.linkText, { color: theme.accent }]}>{label}</Text>
    </Pressable>
  );
}

export function BackHeader({ title, detail, onBack, backLabel }: { title: string; detail?: string; onBack: () => void; backLabel: string }) {
  const theme = usePalette();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`${backLabel}. Aberto: ${title}`} onPress={onBack}
      style={({ pressed }) => [styles.backHeader, { borderBottomColor: theme.border, backgroundColor: pressed ? theme.elevated : 'transparent' }]}>
      <SarauIcon name="back" color={theme.accent} size={18} />
      <View style={styles.rowText}>
        <Text style={[styles.rowTitle, { color: theme.ink }]} numberOfLines={2}>{title}</Text>
        {detail ? <Text style={[styles.rowMeta, { color: theme.muted }]} numberOfLines={2}>{detail}</Text> : null}
      </View>
    </Pressable>
  );
}

function Badge({ label, theme }: { label: string; theme: Theme }) {
  return (
    <View style={[styles.badge, { borderColor: theme.border, backgroundColor: theme.elevated }]}>
      <Text style={[styles.badgeText, { color: theme.muted }]} numberOfLines={1}>{label.toUpperCase()}</Text>
    </View>
  );
}

/**
 * Linha padrão de som/faixa: capa (toque = ouvir), título, tipo + BPM · tom · duração · origem,
 * e os botões de destino (deck A/B, pad, faixa…). Itens que não são áudio indicam onde abrir.
 */
export const TrackRow = memo(function TrackRow({ track, targets, onPick, preview, onPreview, extra }: {
  track: LibraryTrack; targets: PickTarget[]; onPick: (track: LibraryTrack, targetId: string) => void;
  preview: PreviewStatus; onPreview?: (track: LibraryTrack) => void; extra?: ReactNode;
}) {
  const theme = usePalette();
  const playable = isPlayable(track);
  const meta = trackMetaParts(track).join(' · ');
  const label = trackA11yLabel(track);
  const canPreview = playable && !!onPreview;
  const body = (
    <>
      <View style={styles.coverBox}>
        <Cover seed={track.coverSeed} uri={track.coverUrl} size={COVER} />
        {canPreview ? (
          <View style={[styles.previewBadge, { backgroundColor: preview === 'idle' ? '#0008' : theme.accent }]}>
            {preview === 'loading' ? <ActivityIndicator size="small" color={theme.accentInk} />
              : <SarauIcon name={preview === 'playing' ? 'stop' : 'play'} size={12} color={preview === 'idle' ? '#FFFFFF' : theme.accentInk} />}
          </View>
        ) : null}
      </View>
      <View style={styles.rowText}>
        <Text style={[styles.rowTitle, { color: preview === 'playing' ? theme.accent : theme.ink }]} numberOfLines={1}>{track.title}</Text>
        {/* Selo sempre no início da 2ª linha e metadados numa linha só: todas as linhas com a mesma altura. */}
        <View style={styles.metaLine}>
          <Badge label={typeBadge(track)} theme={theme} />
          {meta ? <Text style={[styles.rowMeta, styles.metaText, { color: theme.muted }]} numberOfLines={1}>{meta}</Text> : null}
        </View>
      </View>
    </>
  );
  return (
    <View style={[styles.row, { borderBottomColor: theme.border }]}>
      {canPreview ? (
        <Pressable accessibilityRole="button" onPress={() => onPreview(track)}
          accessibilityLabel={`${preview === 'idle' ? 'Ouvir' : 'Parar prévia de'} ${label}`}
          accessibilityState={{ busy: preview === 'loading', selected: preview !== 'idle' }}
          style={({ pressed }) => [styles.rowBody, { opacity: pressed ? 0.7 : 1 }]}>
          {body}
        </Pressable>
      ) : <View style={styles.rowBody} accessible accessibilityLabel={label}>{body}</View>}
      {extra}
      {playable ? targets.map(target => (
        <Pressable key={target.id} accessibilityRole="button" accessibilityLabel={`${target.accessibilityLabel}: ${track.title}`}
          onPress={() => onPick(track, target.id)}
          style={({ pressed }) => [styles.target, {
            borderColor: target.color ?? theme.border, backgroundColor: pressed ? theme.accentSoft : theme.elevated,
          }]}>
          <Text style={[styles.targetText, { color: target.color ?? theme.ink }]} numberOfLines={1}>{target.label}</Text>
        </Pressable>
      )) : (
        <Text style={[styles.elsewhere, { color: theme.muted }]} numberOfLines={2}>Abra em Instrumentos</Text>
      )}
    </View>
  );
});

/** Linha de pack do Acervo: nome, autor · licença e contagem por tipo. */
export const PackRow = memo(function PackRow({ pack, onPress }: { pack: LibraryCollection; onPress: (pack: LibraryCollection) => void }) {
  const theme = usePalette();
  const byline = packByline(pack);
  const counts = countsLine(pack.countsByType) || (pack.itemCount ? `${pack.itemCount} itens` : '');
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={[`Pack ${pack.title}`, byline, counts].filter(Boolean).join(', ')}
      onPress={() => onPress(pack)}
      style={({ pressed }) => [styles.row, { borderBottomColor: theme.border, backgroundColor: pressed ? theme.elevated : 'transparent' }]}>
      <Cover seed={pack.coverSeed} uri={pack.coverUrl} size={COVER} />
      <View style={styles.rowText}>
        <Text style={[styles.rowTitle, { color: theme.ink }]} numberOfLines={2}>{pack.title}</Text>
        {byline ? <Text style={[styles.rowMeta, { color: theme.muted }]} numberOfLines={1}>{byline}</Text> : null}
        {counts ? <Text style={[styles.rowMeta, { color: theme.ink }]} numberOfLines={2}>{counts}</Text> : null}
      </View>
      <SarauIcon name="chevronRight" size={18} color={theme.muted} />
    </Pressable>
  );
});

/** Cartão de álbum/playlist num carrossel. */
export function CollectionCard({ item, onPress }: { item: LibraryCollection; onPress: (item: LibraryCollection) => void }) {
  const theme = usePalette();
  const kind = item.kind === 'playlist' ? 'Playlist' : item.kind === 'pack' ? 'Pack' : 'Álbum';
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={[`${kind} ${item.title}`, item.subtitle].filter(Boolean).join(', ')}
      onPress={() => onPress(item)} style={({ pressed }) => [styles.card, { opacity: pressed ? 0.7 : 1 }]}>
      <Cover seed={item.coverSeed} uri={item.coverUrl} size={104} />
      <Text style={[styles.cardTitle, { color: theme.ink }]} numberOfLines={2}>{item.title}</Text>
      {item.subtitle ? <Text style={[styles.rowMeta, { color: theme.muted }]} numberOfLines={1}>{item.subtitle}</Text> : null}
    </Pressable>
  );
}

export function Carousel({ items, onPress, label }: { items: LibraryCollection[]; onPress: (item: LibraryCollection) => void; label: string }) {
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false} accessibilityLabel={label} contentContainerStyle={styles.carousel}>
      {items.map(item => <CollectionCard key={`${item.kind}:${item.id}`} item={item} onPress={onPress} />)}
    </ScrollView>
  );
}

/** Rodapé de paginação: carregar mais, carregando, ou erro com tentar de novo. */
export function LoadMore({ hasMore, loading, error, onPress }: { hasMore: boolean; loading: boolean; error?: string; onPress: () => void }) {
  const theme = usePalette();
  if (!hasMore) return <View style={styles.footerSpace} />;
  return (
    <View style={styles.pagination}>
      {error ? <Text accessibilityLiveRegion="polite" style={[styles.statusText, { color: theme.danger }]}>{error}</Text> : null}
      {loading ? <ActivityIndicator color={theme.accent} accessibilityLabel="Carregando mais resultados" />
        : <ActionButton label={error ? 'Tentar de novo' : 'Carregar mais'} icon={error ? 'refresh' : 'chevronDown'} onPress={onPress} />}
    </View>
  );
}

export const libraryStyles = StyleSheet.create({
  bar: { gap: 8, paddingHorizontal: 12, paddingTop: 8, paddingBottom: 4 },
  fill: { flex: 1, minHeight: 0 },
});

const styles = StyleSheet.create({
  // Sem encolher: numa coluna apertada (Filtros abertos, fonte grande) o ScrollView cortava os chips embaixo.
  chipScroll: { flexGrow: 0, flexShrink: 0 },
  chipRow: { gap: 6, paddingHorizontal: 12, paddingVertical: 4, alignItems: 'center' },
  chip: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 14, paddingVertical: 6, borderRadius: 22,
    borderWidth: StyleSheet.hairlineWidth },
  chipText: { fontSize: 14, fontWeight: '700' },
  chipCount: { fontSize: 13, fontWeight: '600', fontVariant: ['tabular-nums'] },
  search: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 7, paddingLeft: 12, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth },
  input: { flex: 1, minWidth: 0, fontSize: 16, paddingVertical: 8, paddingRight: 6 },
  clear: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  action: { minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7, paddingHorizontal: 16,
    borderRadius: 12, borderWidth: StyleSheet.hairlineWidth },
  actionText: { fontSize: 15, fontWeight: '700', flexShrink: 1 },
  status: { alignItems: 'center', gap: 10, paddingHorizontal: 20, paddingVertical: 28 },
  statusIcon: { width: 52, height: 52, borderRadius: 26, alignItems: 'center', justifyContent: 'center' },
  statusTitle: { fontSize: 17, fontWeight: '800', textAlign: 'center' },
  statusText: { fontSize: 14, lineHeight: 20, textAlign: 'center', maxWidth: 360 },
  statusActions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 8, marginTop: 4 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 64, paddingHorizontal: 12, paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth },
  rowBody: { flex: 1, minWidth: 0, minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 10 },
  rowText: { flex: 1, minWidth: 0 },
  rowTitle: { fontSize: 15, fontWeight: '700' },
  rowMeta: { fontSize: 12, marginTop: 2 },
  metaLine: { flexDirection: 'row', alignItems: 'center', flexWrap: 'nowrap', gap: 6, marginTop: 3 },
  metaText: { marginTop: 0, flex: 1, minWidth: 0 },
  badge: { flexShrink: 0, borderRadius: 5, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 5, paddingVertical: 1 },
  badgeText: { fontSize: 10, fontWeight: '800', letterSpacing: 0.4 },
  coverBox: { width: COVER, height: COVER },
  // Dentro da miniatura (antes vazava 4 pt para fora).
  previewBadge: { position: 'absolute', right: 3, bottom: 3, width: 20, height: 20, borderRadius: 10,
    alignItems: 'center', justifyContent: 'center' },
  target: { minWidth: 44, minHeight: 44, borderRadius: 10, borderWidth: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 10 },
  targetText: { fontSize: 14, fontWeight: '800' },
  elsewhere: { fontSize: 12, maxWidth: 96, textAlign: 'right' },
  skeletonCover: { width: 44, height: 44, borderRadius: 8 },
  skeletonLine: { height: 12, borderRadius: 6 },
  skeletonMeta: { height: 10, marginTop: 8 },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingTop: 14, paddingBottom: 2, minHeight: 44 },
  sectionTitleBox: { flex: 1, minWidth: 0 },
  sectionTitle: { fontSize: 17, fontWeight: '800', letterSpacing: -0.2 },
  sectionDetail: { fontSize: 12, marginTop: 1 },
  link: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 6 },
  linkText: { fontSize: 14, fontWeight: '700' },
  backHeader: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 52, paddingHorizontal: 12, paddingVertical: 6,
    borderBottomWidth: StyleSheet.hairlineWidth },
  card: { width: 112, gap: 4 },
  cardTitle: { fontSize: 13, fontWeight: '700', marginTop: 2 },
  carousel: { gap: 10, paddingHorizontal: 12, paddingVertical: 6 },
  pagination: { alignItems: 'center', gap: 8, padding: 14 },
  footerSpace: { height: 16 },
});
