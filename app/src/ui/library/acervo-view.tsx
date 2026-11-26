import { useCallback, useMemo, useState } from 'react';
import { FlatList, Keyboard, StyleSheet, Text, View } from 'react-native';
import {
  ACERVO_CHIPS, acervoShowsPacks, activeFilterCount, BPM_RANGES, chipCount, countsLine, emptySuggestion, filterPacks, formatCount,
  KEY_OPTIONS, NO_FILTERS, packByline, totalCounts, trackKey, type AcervoChip, type AcervoFilters,
} from '../../library/browser-model';
import { useLibrary } from '../../library/provider';
import type { LibraryCollection, LibraryTrack } from '../../library/types';
import { usePalette } from '../../vendor/vitrola/primitives';
import { useAsync, usePagedTracks, type useLibraryPreview } from './hooks';
import {
  ActionButton, BackHeader, Chip, ChipRow, libraryStyles, LoadMore, PackRow, SearchField, SectionHeader, SkeletonRows, StatusBlock,
  TextLink, TrackRow, type PickTarget,
} from './parts';

type Preview = ReturnType<typeof useLibraryPreview>;
type Props = {
  targets: PickTarget[];
  onPick: (track: LibraryTrack, targetId: string) => void;
  preview: Preview;
  samplesOnly?: boolean;
  connectionKey: string;
  /** Muda depois de um envio ao Acervo, para recarregar os packs. */
  refreshToken: number;
};

/**
 * Acervo: abre na lista de packs (nome, autor, licença, contagem por tipo) com chips de tipo;
 * busca, BPM e tom levam à lista de sons, paginada. Um pack abre os sons dele com os mesmos filtros.
 */
export function AcervoView({ targets, onPick, preview, samplesOnly, connectionKey, refreshToken }: Props) {
  const library = useLibrary();
  const theme = usePalette();
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState<AcervoFilters>(samplesOnly ? { ...NO_FILTERS, chip: 'sample' } : NO_FILTERS);
  const [view, setView] = useState<'packs' | 'sounds'>('packs');
  const [pack, setPack] = useState<LibraryCollection | null>(null);
  const [showFilters, setShowFilters] = useState(false);
  const term = query.trim();

  const packs = useAsync(`packs:${connectionKey}:${refreshToken}`, () => library.acervoPacks(refreshToken > 0));
  const showPacks = acervoShowsPacks({ query, pack: pack?.id, filters, view });
  const itemsKey = showPacks ? null : JSON.stringify([connectionKey, refreshToken, term, pack?.id ?? '', filters, !!samplesOnly]);
  const items = usePagedTracks(itemsKey, cursor => library.acervoItems({ query: term, pack: pack?.id, filters, samplesOnly, cursor }), term ? 300 : 0);

  const allPacks = useMemo(() => packs.value ?? [], [packs.value]);
  const totals = useMemo(() => totalCounts(allPacks), [allPacks]);
  const scopeCounts = pack?.countsByType ?? totals;
  const visiblePacks = useMemo(() => filterPacks(allPacks, '', filters.chip), [allPacks, filters.chip]);
  const matchingPacks = useMemo(() => term && !pack ? filterPacks(allPacks, term, filters.chip).slice(0, 4) : [], [allPacks, term, pack, filters.chip]);
  const extraFilters = activeFilterCount(filters);

  const setChip = (chip: AcervoChip) => setFilters(current => ({ ...current, chip }));
  const openPack = useCallback((item: LibraryCollection) => {
    Keyboard.dismiss();
    setQuery('');
    setPack(item);
  }, []);
  const renderTrack = useCallback(({ item }: { item: LibraryTrack }) => (
    <TrackRow track={item} targets={targets} onPick={onPick} preview={preview.statusOf(item)} onPreview={preview.available ? preview.toggle : undefined} />
  ), [targets, onPick, preview]);

  const chips = samplesOnly ? (
    <View style={styles.lockedRow}>
      <Text style={[styles.locked, { color: theme.muted }]}>Mostrando só samples</Text>
    </View>
  ) : (
    <ChipRow label="Tipo de som">
      {ACERVO_CHIPS.map(chip => {
        const count = chipCount(scopeCounts, chip.id);
        return <Chip key={chip.id} role="radio" label={chip.label} selected={filters.chip === chip.id} onPress={() => setChip(chip.id)}
          count={packs.value ? formatCount(count) : undefined} />;
      })}
    </ChipRow>
  );

  const filterPanel = showFilters ? (
    <View style={styles.filterPanel}>
      <ChipRow label="Andamento (BPM)">
        {BPM_RANGES.map(range => <Chip key={range.id} role="radio" label={range.label} selected={filters.bpm === range.id}
          onPress={() => setFilters(current => ({ ...current, bpm: range.id }))} accessibilityLabel={`BPM: ${range.label}`} />)}
      </ChipRow>
      <ChipRow label="Tom">
        {KEY_OPTIONS.map(option => <Chip key={option.id} role="radio" label={option.label} selected={filters.key === option.id}
          onPress={() => setFilters(current => ({ ...current, key: option.id }))}
          accessibilityLabel={option.key ? `Tom: ${option.label.replace('m', '')} ${option.scale === 'minor' ? 'menor' : 'maior'}` : option.label} />)}
      </ChipRow>
    </View>
  ) : null;

  const bar = (
    <View style={libraryStyles.bar}>
      <View style={styles.searchRow}>
        <View style={libraryStyles.fill}>
          <SearchField value={query} onChange={setQuery} label="Buscar no Acervo"
            placeholder={pack ? `Buscar em ${pack.title}` : 'Buscar sons e packs (kick, pad, piano…)'} />
        </View>
        <Chip label={extraFilters ? `Filtros · ${extraFilters}` : 'Filtros'} icon="mixer" selected={showFilters || extraFilters > 0}
          onPress={() => setShowFilters(value => !value)}
          accessibilityLabel={`${showFilters ? 'Esconder' : 'Mostrar'} filtros de BPM e tom${extraFilters ? `, ${extraFilters} ativos` : ''}`} />
      </View>
    </View>
  );

  const head = (
    <>
      {bar}
      {chips}
      {filterPanel}
      {!pack && !term && extraFilters === 0 ? (
        <ChipRow label="Ver packs ou sons">
          <Chip role="tab" label="Packs" count={packs.value ? formatCount(visiblePacks.length) : undefined} selected={view === 'packs'} onPress={() => setView('packs')} />
          <Chip role="tab" label="Sons" count={packs.value ? formatCount(chipCount(totals, filters.chip)) : undefined} selected={view === 'sounds'} onPress={() => setView('sounds')} />
        </ChipRow>
      ) : null}
    </>
  );

  if (showPacks) {
    return (
      <View style={libraryStyles.fill}>
        {head}
        <FlatList data={visiblePacks} keyExtractor={item => item.id} renderItem={({ item }) => <PackRow pack={item} onPress={openPack} />}
          keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" initialNumToRender={12} windowSize={7}
          ListHeaderComponent={packs.value?.length ? (
            <SectionHeader title="Packs no homelab" detail={`${formatCount(allPacks.length)} packs · ${countsLine(totals)}`} />
          ) : undefined}
          ListEmptyComponent={packs.loading ? <SkeletonRows label="Carregando os packs" />
            : packs.error ? <StatusBlock icon="warning" title="Acervo indisponível" message={packs.error}>
              <ActionButton label="Tentar de novo" icon="refresh" onPress={packs.retry} />
            </StatusBlock>
              : allPacks.length ? <StatusBlock icon="search" title="Nenhum pack com esse tipo" message={emptySuggestion({ query: '', filters, source: 'acervo' })}>
                <ActionButton label="Ver tudo" onPress={() => setChip('all')} />
              </StatusBlock>
                : <StatusBlock icon="library" title="Acervo vazio" message={emptySuggestion({ query: '', source: 'acervo' })} />}
          ListFooterComponent={<View style={styles.footer} />} />
      </View>
    );
  }

  return (
    <View style={libraryStyles.fill}>
      {pack ? <BackHeader title={pack.title} detail={[packByline(pack), countsLine(pack.countsByType)].filter(Boolean).join(' · ')}
        onBack={() => setPack(null)} backLabel="Voltar aos packs" /> : null}
      {head}
      <FlatList data={items.tracks} keyExtractor={trackKey} renderItem={renderTrack}
        keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" initialNumToRender={12} windowSize={7}
        onEndReachedThreshold={0.4} onEndReached={items.nextCursor && !items.moreError ? items.loadMore : undefined}
        ListHeaderComponent={matchingPacks.length ? (
          <View>
            <SectionHeader title="Packs" />
            {matchingPacks.map(item => <PackRow key={item.id} pack={item} onPress={openPack} />)}
            <SectionHeader title="Sons" />
          </View>
        ) : undefined}
        ListEmptyComponent={items.status === 'loading' ? <SkeletonRows label="Carregando sons" />
          : items.status === 'error' ? <StatusBlock icon="warning" title="Não carregou" message={items.error ?? ''}>
            <ActionButton label="Tentar de novo" icon="refresh" onPress={items.retry} />
          </StatusBlock>
            : <StatusBlock icon="search" title="Nenhum resultado" message={emptySuggestion({ query: term, filters, pack: !!pack, source: 'acervo' })}>
              {extraFilters ? <ActionButton label="Limpar filtros" icon="close" onPress={() => setFilters(current => ({ ...NO_FILTERS, chip: samplesOnly ? 'sample' : current.chip }))} /> : undefined}
              {!samplesOnly && filters.chip !== 'all' ? <ActionButton label="Ver tudo" onPress={() => setChip('all')} /> : null}
              {term && pack ? <ActionButton label="Buscar em todo o Acervo" icon="search" onPress={() => setPack(null)} /> : null}
            </StatusBlock>}
        ListFooterComponent={items.status === 'ready' && items.tracks.length ? (
          <>
            <LoadMore hasMore={!!items.nextCursor} loading={items.loadingMore} error={items.moreError} onPress={items.loadMore} />
            {!items.nextCursor ? <View style={styles.endNote}>
              <TextLink label={pack ? 'Voltar aos packs' : 'Ver os packs'} onPress={() => { setPack(null); setQuery(''); setView('packs'); setFilters(f => ({ ...f, bpm: 'any', key: 'any' })); }} />
            </View> : undefined}
          </>
        ) : undefined} />
    </View>
  );
}

const styles = StyleSheet.create({
  searchRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  filterPanel: { gap: 6, paddingBottom: 4 },
  lockedRow: { paddingHorizontal: 12, paddingVertical: 4 },
  locked: { fontSize: 13, fontWeight: '600' },
  footer: { height: 16 },
  endNote: { alignItems: 'center', paddingBottom: 16 },
});
