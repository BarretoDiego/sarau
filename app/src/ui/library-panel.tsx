import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, Keyboard, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { SOURCE_LABELS, useLibrary } from '../library/provider';
import type { LibraryCollection, LibraryItemFilter, LibrarySourceId, LibraryTrack, LibraryTrackPage } from '../library/types';
import { useRouter } from '../nav/router';
import { formatTime, usePalette } from '../vendor/vitrola/primitives';
import { AcervoImport } from './acervo-import';
import { ControlButton } from './controls';
import { Cover } from './cover';
import { SarauIcon } from './icons';

export type PickTarget = { id: string; label: string; accessibilityLabel: string; color?: string };
type Pick = (track: LibraryTrack, targetId: string) => void;
type Props = {
  targets: PickTarget[];
  onPick: Pick;
  compact?: boolean;
  preferredSource?: 'vitrola' | 'acervo';
  acervoOnly?: boolean;
  samplesOnly?: boolean;
};
type PageResult = LibraryTrackPage & {
  collections?: LibraryCollection[];
  collectionError?: string;
  trackError?: string;
};
type PageRequest = { load: (cursor?: string) => Promise<PageResult> };
type Page = PageResult & { request: PageRequest; error?: string; moreLoading?: boolean; moreError?: string };
type ViewMode = 'tracks' | 'collections';
type Filter = LibraryItemFilter | 'all';

const trackKey = (track: LibraryTrack) => `${track.source}:${track.id}`;
const collectionKey = (collection: LibraryCollection) => `${collection.kind}:${collection.id}`;
const sampleFilters = [{ id: 'all', label: 'Todos' }, { id: 'sample', label: 'Samples' }, { id: 'loop', label: 'Loops' }] as const;

/** Shared source, browse and selection flow for DJ, Pads and Instruments. */
export function LibraryPanel({ preferredSource = 'vitrola', acervoOnly, ...props }: Props) {
  const library = useLibrary();
  const { go } = useRouter();
  const [selected, setSelected] = useState<LibrarySourceId>();
  if (!library.ready) return <LibraryStatus message="Verificando conexões…" loading />;

  const sources: LibrarySourceId[] = library.demo ? ['demo'] : acervoOnly ? ['acervo'] : ['acervo', 'vitrola'];
  const source = library.demo ? 'demo' : acervoOnly ? 'acervo' : selected ?? preferredSource;
  const connection = source === 'acervo' ? library.server : source === 'vitrola' ? library.vitrola : null;
  const connected = source === 'demo' || !!connection;

  return (
    <View style={styles.root}>
      {sources.length > 1 ? <View style={styles.sources} accessibilityRole="tablist" accessibilityLabel="Fontes da biblioteca">
        {sources.map(id => (
          <BrowserTab key={id} label={SOURCE_LABELS[id]} selected={id === source} onPress={() => {
            Keyboard.dismiss();
            setSelected(id);
          }} />
        ))}
      </View> : null}
      {connected ? <LibraryContents key={`${source}:${connection?.baseUrl ?? ''}:${connection?.pairedAt ?? ''}`}
        source={source} {...props} />
      : <LibraryStatus title={source === 'acervo' ? 'Conectar Acervo Sarau' : 'Conectar Vitrola'}
          message={source === 'acervo' ? 'Pareie o servidor do homelab para ver seus packs, samples e loops.'
            : 'Pareie o Vitrola para abrir suas faixas, álbuns e playlists.'}>
          <ControlButton label="Abrir Conexões" text="Abrir Conexões" icon="server" onPress={() => go('pairing')} />
        </LibraryStatus>}
    </View>
  );
}

function LibraryContents({ source, targets, onPick, compact, samplesOnly }: {
  source: LibrarySourceId;
  targets: PickTarget[];
  onPick: (track: LibraryTrack, targetId: string) => void;
  compact?: boolean;
  samplesOnly?: boolean;
}) {
  const theme = usePalette();
  const { browse, collectionTracks, search, server } = useLibrary();
  const [section, setSection] = useState<ViewMode>('tracks');
  const [catalog, setCatalog] = useState<LibraryCollection[]>([]);
  const [collection, setCollection] = useState<LibraryCollection | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [page, setPage] = useState<Page | null>(null);
  const [query, setQuery] = useState('');
  const [attempt, retry] = useState(0);
  const [importing, setImporting] = useState(false);
  const inFlight = useRef<{ request: PageRequest } | null>(null);
  const acervo = source === 'acervo';
  const showingPacks = section === 'collections' && !collection;
  const term = query.trim();
  const trackTerm = showingPacks ? '' : term;
  const itemFilter = acervo ? samplesOnly ? 'sample' : filter === 'all' ? undefined : filter : undefined;
  const sourceReadyToImport = acervo && !samplesOnly && server && server.role !== 'friend';
  const request = useMemo<PageRequest>(() => ({
    load: cursor => trackTerm
      ? search(source, trackTerm, cursor, itemFilter, collection ?? undefined)
      : collection
        ? collectionTracks(source, collection, cursor, itemFilter)
        : browse(source, cursor, showingPacks ? undefined : itemFilter),
  }), [attempt, browse, collectionTracks, search, source, collection, trackTerm, itemFilter, showingPacks]);
  const current = page?.request === request ? page : null;
  const loading = current === null;
  const sectionWord = acervo ? 'Packs' : 'Coleções';
  const trackWord = acervo ? 'Sons' : 'Faixas';
  const visibleCollections = useMemo(() => term
    ? catalog.filter(item => `${item.title} ${item.subtitle ?? ''}`.toLocaleLowerCase('pt-BR').normalize('NFD').replace(/\p{Diacritic}/gu, '')
      .includes(term.toLocaleLowerCase('pt-BR').normalize('NFD').replace(/\p{Diacritic}/gu, '')))
    : catalog, [catalog, term]);

  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      request.load().then(result => {
        if (!live) return;
        if (result.collections) setCatalog(result.collections);
        setPage({ request, ...result });
      }).catch((error: unknown) => {
        if (live) setPage({ request, tracks: [], nextCursor: null, error: error instanceof Error ? error.message : 'Falha ao carregar a biblioteca.' });
      });
    }, trackTerm ? 250 : 0);
    return () => {
      live = false;
      clearTimeout(timer);
      if (inFlight.current?.request === request) inFlight.current = null;
    };
  }, [request, trackTerm]);

  const loadMore = () => {
    const cursor = current?.nextCursor;
    if (!current || !cursor || inFlight.current?.request === request) return;
    const pending = { request };
    inFlight.current = pending;
    Keyboard.dismiss();
    setPage({ ...current, moreLoading: true, moreError: undefined });
    void request.load(cursor).then(result => {
      if (inFlight.current !== pending) return;
      setPage(previous => {
        if (previous?.request !== request) return previous;
        const keys = new Set(previous.tracks.map(trackKey));
        const additional = result.tracks.filter(track => {
          const key = trackKey(track);
          if (keys.has(key)) return false;
          keys.add(key);
          return true;
        });
        return {
          ...previous,
          tracks: [...previous.tracks, ...additional],
          nextCursor: result.nextCursor === cursor ? null : result.nextCursor,
          moreLoading: false,
        };
      });
    }).catch((error: unknown) => {
      if (inFlight.current !== pending) return;
      setPage(previous => previous?.request === request
        ? { ...previous, moreLoading: false, moreError: error instanceof Error ? error.message : 'Falha ao buscar mais resultados.' }
        : previous);
    }).finally(() => {
      if (inFlight.current === pending) inFlight.current = null;
    });
  };

  const pick = useCallback<Pick>((track, target) => {
    Keyboard.dismiss();
    onPick(track, target);
  }, [onPick]);
  const renderTrack = useCallback(({ item }: { item: LibraryTrack }) => (
    <TrackRow track={item} targets={targets} onPick={pick} />
  ), [targets, pick]);
  const setView = (next: ViewMode, item: LibraryCollection | null = null) => {
    Keyboard.dismiss();
    setQuery('');
    setCollection(item);
    setFilter('all');
    setSection(next);
  };

  if (importing && sourceReadyToImport) return <AcervoImport connection={sourceReadyToImport}
    onBack={() => setImporting(false)} onImported={() => { setImporting(false); setView('collections'); retry(count => count + 1); }} />;

  const error = current?.error ?? (showingPacks ? current?.collectionError : current?.trackError);
  const emptyMessage = term ? 'Nenhum resultado para esta busca.'
    : showingPacks ? (acervo ? 'Nenhum pack no Acervo.' : 'Nenhuma coleção disponível.')
      : collection ? (acervo ? (samplesOnly ? 'Este pack não tem samples disponíveis.' : 'Este pack não tem áudio tocável. Veja os formatos na lista de packs.')
        : 'Esta coleção está vazia.')
        : acervo ? (samplesOnly ? 'Nenhum sample disponível.' : 'Nenhum sample ou loop disponível.') : 'Nenhuma faixa disponível.';
  const empty = loading ? <LibraryStatus message={trackTerm ? 'Buscando…' : 'Carregando biblioteca…'} loading />
    : error ? <LibraryStatus title={showingPacks ? `Falha ao carregar ${sectionWord.toLowerCase()}` : 'Biblioteca indisponível'} message={error}>
      <ControlButton label="Tentar novamente" text="Tentar novamente" icon="refresh" onPress={() => retry(value => value + 1)} />
    </LibraryStatus> : <LibraryStatus message={emptyMessage} />;

  return (
    <View style={styles.root}>
      <View style={[styles.tools, compact && styles.toolsWide]}>
        {collection ? <Pressable accessibilityRole="button" accessibilityLabel={`Voltar para ${sectionWord.toLowerCase()}`}
          onPress={() => setView('collections')} style={styles.collectionBack}>
          <SarauIcon name="back" color={theme.accent} size={17} />
          <Text style={[styles.collectionTitle, { color: theme.ink }]} numberOfLines={1}>{collection.title}</Text>
        </Pressable> : <View style={styles.sections} accessibilityRole="tablist" accessibilityLabel="Explorar biblioteca">
          <BrowserTab label={trackWord} selected={!showingPacks} onPress={() => setView('tracks')} />
          <BrowserTab label={sectionWord} selected={showingPacks} onPress={() => setView('collections')} />
          {sourceReadyToImport && showingPacks ? <ControlButton label="Importar para o Acervo" text="Importar" icon="plus"
            onPress={() => { Keyboard.dismiss(); setImporting(true); }} /> : null}
        </View>}
        <View style={[styles.search, { backgroundColor: theme.elevated, borderColor: theme.border }]}>
          <SarauIcon name="search" color={theme.muted} size={17} />
          <TextInput value={query} onChangeText={setQuery} placeholder={showingPacks ? `Buscar ${sectionWord.toLowerCase()}` : acervo ? 'Buscar nome ou tag' : 'Buscar faixa ou artista'}
            placeholderTextColor={theme.muted} accessibilityLabel="Buscar na biblioteca" style={[styles.input, { color: theme.ink }]}
            returnKeyType="search" autoCorrect={false} />
          {query ? <Pressable accessibilityRole="button" accessibilityLabel="Limpar busca" style={styles.clear} onPress={() => setQuery('')}>
            <SarauIcon name="close" size={16} color={theme.muted} />
          </Pressable> : null}
        </View>
      </View>
      {acervo && !showingPacks && !samplesOnly ? <View style={styles.filters} accessibilityRole="tablist" accessibilityLabel="Tipo de som">
        {sampleFilters.map(option => <BrowserTab key={option.id} label={option.label} selected={filter === option.id}
          onPress={() => setFilter(option.id)} quiet />)}
      </View> : null}
      {showingPacks ? (
        <FlatList key="collections" data={loading || error ? [] : visibleCollections} keyExtractor={collectionKey}
          initialNumToRender={12} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" ListEmptyComponent={empty}
          renderItem={({ item }) => <CollectionRow item={item} onPress={() => setView('collections', item)} />} />
      ) : (
        <FlatList key={term ? `search:${term}` : collection ? collectionKey(collection) : 'tracks'}
          data={current?.tracks ?? []} keyExtractor={trackKey} renderItem={renderTrack} initialNumToRender={12} windowSize={7}
          keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" ListEmptyComponent={empty}
          ListFooterComponent={current?.nextCursor ? (
            <View style={styles.pagination}>
              {current.moreError ? <Text accessibilityLiveRegion="polite" style={[styles.message, { color: theme.muted }]}>{current.moreError}</Text> : null}
              {current.moreLoading ? <LibraryStatus message="Carregando mais resultados…" loading /> :
                <ControlButton label="Carregar mais resultados" text={current.moreError ? 'Tentar novamente' : 'Carregar mais'} onPress={loadMore} />}
            </View>
          ) : undefined} />
      )}
    </View>
  );
}

function BrowserTab({ label, selected, onPress, quiet }: { label: string; selected: boolean; onPress: () => void; quiet?: boolean }) {
  const theme = usePalette();
  return <Pressable accessibilityRole="tab" accessibilityState={{ selected }} accessibilityLabel={label} onPress={onPress}
    style={({ pressed }) => [styles.tab, quiet && styles.quietTab, {
      backgroundColor: selected ? (quiet ? theme.accentSoft : theme.accent) : theme.elevated,
      borderColor: selected ? theme.accent : theme.border, opacity: pressed ? 0.74 : 1,
    }]}>
    <Text style={[styles.tabText, { color: selected && !quiet ? theme.accentInk : theme.ink }]}>{label}</Text>
  </Pressable>;
}

function LibraryStatus({ title, message, loading, children }: { title?: string; message: string; loading?: boolean; children?: React.ReactNode }) {
  const theme = usePalette();
  return <View style={styles.empty}>
    {loading ? <ActivityIndicator color={theme.accent} accessible={false} /> : null}
    {title ? <Text accessibilityRole="header" style={[styles.statusTitle, { color: theme.ink }]}>{title}</Text> : null}
    <Text accessibilityLiveRegion="polite" style={[styles.message, { color: theme.muted }]}>{message}</Text>
    {children}
  </View>;
}

function CollectionRow({ item, onPress }: { item: LibraryCollection; onPress: () => void }) {
  const theme = usePalette();
  const counts = item.countsByType;
  const count = counts ? (counts.sample ?? 0) + (counts.loop ?? 0) : undefined;
  const details = [
    item.subtitle,
    count === undefined ? undefined : `${count} ${count === 1 ? 'som' : 'sons'}`,
    counts?.instrument ? `${counts.instrument} ${counts.instrument === 1 ? 'mapa de instrumento' : 'mapas de instrumentos'}` : undefined,
  ].filter(Boolean).join(' · ');
  return <Pressable accessibilityRole="button" accessibilityLabel={[item.title, details].filter(Boolean).join(', ')} onPress={onPress}
    style={({ pressed }) => [styles.row, { borderBottomColor: theme.border, backgroundColor: pressed ? theme.elevated : 'transparent' }]}>
    <Cover seed={item.coverSeed} uri={item.coverUrl} size={42} />
    <View style={styles.rowText}>
      <Text style={[styles.rowTitle, { color: theme.ink }]} numberOfLines={2}>{item.title}</Text>
      {details ? <Text style={[styles.rowMeta, { color: theme.muted }]} numberOfLines={2}>{details}</Text> : null}
    </View>
    <SarauIcon name="chevronRight" size={18} color={theme.muted} />
  </Pressable>;
}

const TrackRow = memo(function TrackRow({ track, targets, onPick }: { track: LibraryTrack; targets: PickTarget[]; onPick: Pick }) {
  const theme = usePalette();
  const first = targets.length === 1 ? targets[0] : undefined;
  const duration = track.durationSecs ? formatTime(track.durationSecs) : undefined;
  const tempo = track.bpm ? `${track.bpm.toFixed(1)} BPM` : undefined;
  const labels = [track.artist, track.source === 'acervo' ? track.album : undefined, duration, tempo, track.key].filter(Boolean);
  const info = <>
    <Cover seed={track.coverSeed} uri={track.coverUrl} size={42} />
    <View style={styles.rowText}>
      <Text style={[styles.rowTitle, { color: theme.ink }]} numberOfLines={2}>{track.title}</Text>
      {labels.length ? <Text style={[styles.rowMeta, { color: theme.muted }]} numberOfLines={2}>{labels.join(' · ')}</Text> : null}
    </View>
  </>;
  if (first) return <Pressable accessibilityRole="button" accessibilityLabel={`${first.accessibilityLabel}: ${[track.title, ...labels].join(', ')}`}
    onPress={() => onPick(track, first.id)} style={({ pressed }) => [styles.row, {
      borderBottomColor: theme.border, backgroundColor: pressed ? theme.elevated : 'transparent',
    }]}>
    {info}
    <View style={[styles.target, { borderColor: theme.border, backgroundColor: theme.elevated }]}>
      <Text style={[styles.tabText, { color: first.color ?? theme.ink }]}>Usar</Text>
    </View>
  </Pressable>;
  return <View style={[styles.row, { borderBottomColor: theme.border }]}>
    {info}
    {targets.map(target => <Pressable key={target.id} accessibilityRole="button" accessibilityLabel={`${target.accessibilityLabel}: ${track.title}`}
      onPress={() => onPick(track, target.id)} style={({ pressed }) => [styles.target, {
        borderColor: theme.border, backgroundColor: theme.elevated, opacity: pressed ? 0.65 : 1,
      }]}>
      <Text style={[styles.tabText, { color: target.color ?? theme.ink }]}>{target.label}</Text>
    </Pressable>)}
  </View>;
});

const styles = StyleSheet.create({
  root: { flex: 1, minHeight: 0 },
  sources: { flexDirection: 'row', gap: 7, paddingHorizontal: 12, paddingTop: 10 },
  tools: { gap: 6, paddingHorizontal: 12, paddingTop: 8, paddingBottom: 6 },
  toolsWide: { flexDirection: 'row', alignItems: 'center' },
  sections: { flexDirection: 'row', gap: 6, flexWrap: 'wrap' },
  filters: { flexDirection: 'row', gap: 6, paddingHorizontal: 12, paddingBottom: 4 },
  tab: { flexGrow: 1, minHeight: 44, paddingHorizontal: 10, borderRadius: 9, borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center', justifyContent: 'center' },
  quietTab: { flexGrow: 0 },
  tabText: { fontSize: 13, fontWeight: '700' },
  search: { flexGrow: 1, minWidth: 145, minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 7,
    paddingLeft: 10, borderRadius: 9, borderWidth: StyleSheet.hairlineWidth },
  input: { flex: 1, minWidth: 0, fontSize: 15, paddingVertical: 7, paddingRight: 6 },
  clear: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  collectionBack: { flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44, flexShrink: 1 },
  collectionTitle: { flexShrink: 1, fontSize: 15, fontWeight: '800' },
  message: { textAlign: 'center', fontSize: 14, lineHeight: 20, maxWidth: 340 },
  statusTitle: { fontSize: 17, fontWeight: '700', textAlign: 'center' },
  empty: { alignItems: 'center', gap: 10, padding: 16 },
  pagination: { alignItems: 'center', gap: 8, padding: 12 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 9, minHeight: 57, paddingHorizontal: 12, paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth },
  rowText: { flex: 1, minWidth: 0 },
  rowTitle: { fontSize: 15, fontWeight: '700' },
  rowMeta: { fontSize: 12, marginTop: 2 },
  target: { minWidth: 44, minHeight: 44, borderRadius: 8, borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center', justifyContent: 'center', paddingHorizontal: 9 },
});
