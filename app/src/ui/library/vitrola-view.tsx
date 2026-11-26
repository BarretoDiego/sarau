import { useCallback, useMemo, useState } from 'react';
import { FlatList, Keyboard, StyleSheet, View } from 'react-native';
import { emptySuggestion, formatCount, trackKey, type VitrolaSection } from '../../library/browser-model';
import { useLibrary } from '../../library/provider';
import type { LibraryCollection, LibraryTrack } from '../../library/types';
import { useAsync, usePagedTracks, type useLibraryPreview } from './hooks';
import {
  ActionButton, BackHeader, Carousel, libraryStyles, LoadMore, SearchField, SectionHeader, SkeletonRows, StatusBlock, TextLink, TrackRow,
  type PickTarget,
} from './parts';

type Preview = ReturnType<typeof useLibraryPreview>;
type Props = { targets: PickTarget[]; onPick: (track: LibraryTrack, targetId: string) => void; preview: Preview; connectionKey: string };
type Row =
  | { type: 'header'; id: string; title: string; detail?: string; action?: 'more' | 'less' | 'shuffle' }
  | { type: 'track'; id: string; track: LibraryTrack }
  | { type: 'carousel'; id: string; items: LibraryCollection[]; label: string }
  | { type: 'error'; id: string; message: string };

const PREVIEW_COUNT = 6;

/** Vitrola: abre com Recentes, Aleatórias, Álbuns e Playlists; busca paginada; álbum/playlist abre as faixas. */
export function VitrolaView({ targets, onPick, preview, connectionKey }: Props) {
  const library = useLibrary();
  const [query, setQuery] = useState('');
  const [collection, setCollection] = useState<LibraryCollection | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [shuffle, setShuffle] = useState<{ tracks?: LibraryTrack[]; loading: boolean }>({ loading: false });
  const term = query.trim();

  const home = useAsync(term || collection ? null : `home:${connectionKey}`, library.vitrolaHome);
  const opened = useAsync(collection ? `collection:${collection.kind}:${collection.id}` : null,
    () => library.collectionTracks('vitrola', collection!));
  const results = usePagedTracks(term && !collection ? `search:${term}` : null, cursor => library.vitrolaSearch(term, cursor), 320);

  const reshuffle = useCallback(() => {
    setShuffle(current => ({ ...current, loading: true }));
    library.vitrolaRandom().then(tracks => setShuffle({ tracks, loading: false }), () => setShuffle(current => ({ ...current, loading: false })));
  }, [library]);

  const open = useCallback((item: LibraryCollection) => {
    Keyboard.dismiss();
    setQuery('');
    setCollection(item);
  }, []);

  const rows = useMemo<Row[]>(() => {
    if (collection || term) return [];
    const sections: VitrolaSection[] = home.value ?? [];
    return sections.flatMap<Row>(section => {
      if (section.kind === 'collections') {
        return [
          { type: 'header', id: `h:${section.id}`, title: section.title, detail: `${formatCount(section.collections.length)}` },
          section.error ? { type: 'error', id: `e:${section.id}`, message: section.error }
            : { type: 'carousel', id: `c:${section.id}`, items: section.collections, label: section.title },
        ];
      }
      const list = section.id === 'random' && shuffle.tracks ? shuffle.tracks : section.tracks;
      const open = !!expanded[section.id];
      const visible = open ? list : list.slice(0, PREVIEW_COUNT);
      const action = section.id === 'random' ? 'shuffle' as const : list.length > PREVIEW_COUNT ? (open ? 'less' as const : 'more' as const) : undefined;
      return [
        { type: 'header', id: `h:${section.id}`, title: section.title, detail: section.id === 'recent' ? 'Dos álbuns adicionados por último' : 'Para descobrir', action },
        ...(section.error ? [{ type: 'error' as const, id: `e:${section.id}`, message: section.error }]
          : visible.map(track => ({ type: 'track' as const, id: `${section.id}:${trackKey(track)}`, track }))),
      ];
    });
  }, [home.value, collection, term, expanded, shuffle.tracks]);

  const renderTrack = useCallback((track: LibraryTrack) => (
    <TrackRow track={track} targets={targets} onPick={onPick} preview={preview.statusOf(track)}
      onPreview={preview.available ? preview.toggle : undefined} />
  ), [targets, onPick, preview]);

  const search = <View style={libraryStyles.bar}>
    <SearchField value={query} onChange={text => { setQuery(text); if (collection && text) setCollection(null); }}
      placeholder="Buscar faixa, artista ou álbum" label="Buscar no Vitrola" />
  </View>;

  if (collection) {
    return (
      <View style={libraryStyles.fill}>
        <BackHeader title={collection.title} detail={[collection.kind === 'playlist' ? 'Playlist' : 'Álbum', collection.subtitle].filter(Boolean).join(' · ')}
          onBack={() => setCollection(null)} backLabel="Voltar ao Vitrola" />
        <FlatList data={opened.value?.tracks ?? []} keyExtractor={trackKey} renderItem={({ item }) => renderTrack(item)}
          keyboardShouldPersistTaps="handled" initialNumToRender={12} windowSize={7}
          ListEmptyComponent={opened.loading ? <SkeletonRows label="Carregando faixas" />
            : opened.error ? <StatusBlock icon="warning" title="Não abriu" message={opened.error}>
              <ActionButton label="Tentar de novo" icon="refresh" onPress={opened.retry} />
            </StatusBlock> : <StatusBlock icon="library" message="Este álbum não tem faixas." />} />
      </View>
    );
  }

  if (term) {
    return (
      <View style={libraryStyles.fill}>
        {search}
        <FlatList data={results.tracks} keyExtractor={trackKey} renderItem={({ item }) => renderTrack(item)}
          keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" initialNumToRender={12} windowSize={7}
          onEndReachedThreshold={0.4} onEndReached={results.nextCursor && !results.moreError ? results.loadMore : undefined}
          ListEmptyComponent={results.status === 'loading' ? <SkeletonRows label="Buscando no Vitrola" />
            : results.status === 'error' ? <StatusBlock icon="warning" title="A busca falhou" message={results.error ?? ''}>
              <ActionButton label="Tentar de novo" icon="refresh" onPress={results.retry} />
            </StatusBlock>
              : <StatusBlock icon="search" title="Nenhum resultado" message={emptySuggestion({ query: term, source: 'vitrola' })}>
                <ActionButton label="Limpar busca" icon="close" onPress={() => setQuery('')} />
              </StatusBlock>}
          ListFooterComponent={results.status === 'ready' && results.tracks.length
            ? <LoadMore hasMore={!!results.nextCursor} loading={results.loadingMore} error={results.moreError} onPress={results.loadMore} /> : undefined} />
      </View>
    );
  }

  return (
    <View style={libraryStyles.fill}>
      {search}
      <FlatList data={rows} keyExtractor={row => row.id} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag"
        initialNumToRender={14} windowSize={7}
        renderItem={({ item: row }) => {
          if (row.type === 'track') return renderTrack(row.track);
          if (row.type === 'carousel') return <Carousel items={row.items} onPress={open} label={row.label} />;
          if (row.type === 'error') return <StatusBlock message={row.message}><ActionButton label="Tentar de novo" icon="refresh" onPress={home.retry} /></StatusBlock>;
          const sectionId = row.id.slice(2);
          return <SectionHeader title={row.title} detail={row.detail} action={row.action === 'shuffle'
            ? <TextLink label={shuffle.loading ? 'Sorteando…' : 'Sortear outras'} onPress={reshuffle} accessibilityLabel="Sortear outras faixas aleatórias" />
            : row.action ? <TextLink label={row.action === 'more' ? 'Ver todas' : 'Ver menos'}
              onPress={() => setExpanded(current => ({ ...current, [sectionId]: !current[sectionId] }))}
              accessibilityLabel={`${row.action === 'more' ? 'Ver todas as faixas de' : 'Ver menos faixas de'} ${row.title}`} /> : undefined} />;
        }}
        ListEmptyComponent={home.loading ? <SkeletonRows label="Carregando o Vitrola" />
          : home.error ? <StatusBlock icon="warning" title="Vitrola indisponível" message={home.error}>
            <ActionButton label="Tentar de novo" icon="refresh" onPress={home.retry} />
          </StatusBlock> : <StatusBlock icon="library" title="Biblioteca vazia" message="O Vitrola ainda não tem faixas. Adicione músicas no homelab ou busque acima." />}
        ListFooterComponent={<View style={styles.footer} />} />
    </View>
  );
}

const styles = StyleSheet.create({
  footer: { height: 16 },
});
