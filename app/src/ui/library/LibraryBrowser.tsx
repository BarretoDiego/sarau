import { useCallback, useEffect, useMemo, useState } from 'react';
import { FlatList, Keyboard, Pressable, StyleSheet, Text, View } from 'react-native';
import { defaultSource, emptySuggestion, sourceTabs, trackKey, type AcervoChip, type BrowserMode } from '../../library/browser-model';
import { useLibrary } from '../../library/provider';
import { cachedSourcePref, loadSourcePrefs, saveSourcePref } from '../../library/source-prefs';
import type { LibrarySourceId, LibraryTrack } from '../../library/types';
import { useRouter } from '../../nav/router';
import { usePalette } from '../../vendor/vitrola/primitives';
import { AcervoView } from './acervo-view';
import { DeviceView } from './device-view';
import { usePagedTracks, useLibraryPreview } from './hooks';
import { ActionButton, libraryStyles, SearchField, SkeletonRows, StatusBlock, TrackRow, type PickTarget } from './parts';
import { VitrolaView } from './vitrola-view';

export type { PickTarget } from './parts';

// Lê cedo a última fonte de cada modo, para o navegador já abrir na aba certa.
void loadSourcePrefs();

export type LibraryBrowserProps = {
  /** Destinos de cada linha (deck A/B, pad, faixa, peça da bateria…). */
  targets: PickTarget[];
  onPick: (track: LibraryTrack, targetId: string) => void;
  /** Quem abriu: define a fonte inicial e onde a última fonte fica lembrada. */
  mode?: BrowserMode;
  /** Layout baixo (celular em paisagem). */
  compact?: boolean;
  /** Fonte inicial quando o modo não tem última escolha (compatibilidade). */
  preferredSource?: 'vitrola' | 'acervo';
  /** Só a aba Acervo (troca de peça da bateria, instrumentos). */
  acervoOnly?: boolean;
  /** Acervo travado em samples. */
  samplesOnly?: boolean;
  /** Busca inicial do Acervo (ex.: `kick` ao trocar o som do bumbo). */
  initialQuery?: string;
  /** Chip de tipo inicial do Acervo (`sample`, `loop`, `kit`, `ir`). */
  initialType?: AcervoChip;
};

const inferMode = (props: LibraryBrowserProps): BrowserMode =>
  props.mode ?? (props.acervoOnly || props.samplesOnly ? 'instruments' : props.preferredSource === 'acervo' ? 'pads' : 'dj');

/**
 * Navegador padrão da biblioteca, igual em DJ, Pads, Estúdio e Instrumentos: abas Vitrola, Acervo e
 * Neste aparelho sempre visíveis; fonte sem pareamento mostra o convite "Parear". Para a prévia ao
 * desmontar (sheet fechado) e ao escolher um destino.
 */
export function LibraryBrowser(props: LibraryBrowserProps) {
  const { targets, onPick, acervoOnly, samplesOnly, initialQuery, initialType } = props;
  const library = useLibrary();
  const mode = inferMode(props);
  const tabs = useMemo(() => sourceTabs({ demo: library.demo, vitrolaPaired: !!library.vitrola, acervoPaired: !!library.server, acervoOnly }),
    [library.demo, library.vitrola, library.server, acervoOnly]);
  const [chosen, setChosen] = useState<LibrarySourceId | null>(null);
  const [remembered, setRemembered] = useState(() => cachedSourcePref(mode) ?? null);
  const [refreshToken, setRefreshToken] = useState(0);
  const preview = useLibraryPreview();

  useEffect(() => {
    let live = true;
    void loadSourcePrefs().then(prefs => { if (live) setRemembered(prefs[mode] ?? null); });
    return () => { live = false; };
  }, [mode]);

  // Aberto já filtrado (troca de peça da bateria): começa no Acervo, onde a busca vale.
  const fallback = initialQuery || initialType ? 'acervo' : props.preferredSource && !remembered ? props.preferredSource : remembered;
  const source = chosen && tabs.some(tab => tab.id === chosen) ? chosen : defaultSource(tabs, mode, fallback, samplesOnly);
  const tab = tabs.find(item => item.id === source) ?? tabs[0];

  const select = (id: LibrarySourceId) => {
    Keyboard.dismiss();
    preview.stop();
    setChosen(id);
    saveSourcePref(mode, id);
  };
  const pick = useCallback((track: LibraryTrack, targetId: string) => {
    Keyboard.dismiss();
    preview.stop();
    if (track.source !== 'demo') saveSourcePref(mode, track.source);
    onPick(track, targetId);
  }, [preview, onPick, mode]);

  if (!library.ready) return <SkeletonRows label="Verificando conexões" />;

  const connectionKey = source === 'vitrola' ? `${library.vitrola?.baseUrl}:${library.vitrola?.pairedAt}`
    : `${library.server?.baseUrl}:${library.server?.pairedAt}`;

  return (
    <View style={libraryStyles.fill}>
      {tabs.length > 1 ? <SourceTabs tabs={tabs} selected={source} onSelect={select} /> : null}
      {!tab.paired ? <PairPrompt source={source} />
        : source === 'vitrola' ? <VitrolaView key={connectionKey} targets={targets} onPick={pick} preview={preview} connectionKey={connectionKey} />
          : source === 'acervo' ? <AcervoView key={`${connectionKey}:${samplesOnly ? 's' : 'a'}`} targets={targets} onPick={pick} preview={preview}
            samplesOnly={samplesOnly} connectionKey={connectionKey} refreshToken={refreshToken}
            initialQuery={initialQuery} initialType={initialType} />
            : source === 'device' ? <DeviceView targets={targets} onPick={pick} preview={preview}
              onImported={() => { setRefreshToken(value => value + 1); select('acervo'); }} />
              : <DemoView targets={targets} onPick={pick} preview={preview} />}
    </View>
  );
}

function SourceTabs({ tabs, selected, onSelect }: { tabs: ReturnType<typeof sourceTabs>; selected: LibrarySourceId; onSelect: (id: LibrarySourceId) => void }) {
  const theme = usePalette();
  return (
    <View accessibilityRole="tablist" accessibilityLabel="Fontes da biblioteca" style={[styles.tabs, { borderBottomColor: theme.border }]}>
      {tabs.map(item => {
        const active = item.id === selected;
        return (
          <Pressable key={item.id} accessibilityRole="tab" accessibilityState={{ selected: active }}
            accessibilityLabel={`${item.label}${item.paired ? '' : ', não pareado'}`} onPress={() => onSelect(item.id)}
            style={({ pressed }) => [styles.tab, { opacity: pressed ? 0.7 : 1 }]}>
            <View style={styles.tabLabel}>
              {/* Até 2 linhas: com fonte grande "Neste aparelho" quebra em vez de virar "Neste apare…". */}
              <Text style={[styles.tabText, { color: active ? theme.ink : theme.muted }]} numberOfLines={2}>{item.label}</Text>
              {!item.paired ? <View style={[styles.dot, { borderColor: theme.muted }]} /> : null}
            </View>
            <View style={[styles.indicator, { backgroundColor: active ? theme.accent : 'transparent' }]} />
          </Pressable>
        );
      })}
    </View>
  );
}

function PairPrompt({ source }: { source: LibrarySourceId }) {
  const { go } = useRouter();
  const acervo = source === 'acervo';
  return (
    <StatusBlock icon={acervo ? 'server' : 'library'} title={acervo ? 'Acervo não pareado' : 'Vitrola não pareado'}
      message={acervo
        ? 'Pareie o servidor Sarau do homelab para ver os packs, samples, loops, kits e IRs salvos lá.'
        : 'Pareie o Vitrola para abrir as faixas, álbuns e playlists da sua biblioteca.'}>
      <ActionButton label="Parear" icon="qr" primary onPress={() => go('pairing')}
        accessibilityLabel={acervo ? 'Parear o Acervo' : 'Parear o Vitrola'} />
    </StatusBlock>
  );
}

function DemoView({ targets, onPick, preview }: { targets: PickTarget[]; onPick: (track: LibraryTrack, targetId: string) => void; preview: ReturnType<typeof useLibraryPreview> }) {
  const library = useLibrary();
  const [query, setQuery] = useState('');
  const term = query.trim();
  const page = usePagedTracks(`demo:${term}`, cursor => library.search('demo', term, cursor), term ? 200 : 0);
  return (
    <View style={libraryStyles.fill}>
      <View style={libraryStyles.bar}>
        <SearchField value={query} onChange={setQuery} placeholder="Buscar faixa ou artista" label="Buscar na demonstração" />
      </View>
      <FlatList data={page.tracks} keyExtractor={trackKey} keyboardShouldPersistTaps="handled"
        renderItem={({ item }) => <TrackRow track={item} targets={targets} onPick={onPick} preview={preview.statusOf(item)}
          onPreview={preview.available ? preview.toggle : undefined} />}
        ListEmptyComponent={page.status === 'loading' ? <SkeletonRows /> : <StatusBlock icon="search" title="Nenhum resultado"
          message={emptySuggestion({ query: term, source: 'demo' })} />} />
    </View>
  );
}

const styles = StyleSheet.create({
  tabs: { flexDirection: 'row', paddingHorizontal: 6, borderBottomWidth: StyleSheet.hairlineWidth },
  tab: { flex: 1, minHeight: 48, justifyContent: 'flex-end', alignItems: 'center' },
  tabLabel: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 5, paddingHorizontal: 4, paddingTop: 6, paddingBottom: 9,
    alignSelf: 'stretch' },
  tabText: { fontSize: 15, fontWeight: '800', textAlign: 'center', flexShrink: 1 },
  dot: { width: 7, height: 7, borderRadius: 4, borderWidth: 1.5 },
  indicator: { alignSelf: 'stretch', height: 3, borderRadius: 2, marginHorizontal: 10 },
});
