import { File, Paths } from 'expo-file-system';
import { isAvailableAsync, shareAsync } from 'expo-sharing';
import { useEffect, useLayoutEffect, useRef, useState, type ComponentRef } from 'react';
import { ActivityIndicator, Platform, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter } from '../../nav/router';
import { ControlButton, Fader, Segmented } from '../../ui/controls';
import { useMasterRecording } from '../../ui/record-button';
import { usePaletteFor } from '../../ui/cover';
import { Screen, TopBar } from '../../ui/screen';
import { Sheet } from '../../ui/sheet';
import { GlassSurface } from '../../vendor/vitrola/glass';
import { usePalette } from '../../vendor/vitrola/primitives';
import { useLibrary } from '../../library/provider';
import { LibraryPanel } from '../../ui/library-panel';
import { DrumInstrument } from './DrumInstrument';
import { DRUM_PIECES } from './drum-pattern';
import { MelodicInstrument } from './MelodicInstrument';
import { encodeInstrumentMidi } from './instrument-midi';
import type { InstrumentPlayback } from './instrument-playback';
import { useInstruments } from './instrument-session';
import { useInstrumentSounds } from './instrument-sounds';
import { stringVoicing } from './melodic-theory';
import { SoundBrowser } from './SoundBrowser';
import type { SoundOption, SoundSlot } from './sound-catalog';
import type { TakeAudioStart } from './take-audio';
import { SoundButton, ToneControls } from './SoundControls';

/** Prévia de um timbre sintetizado: uma frase curta na própria voz (só quando ela é a voz em uso). */
function previewSynth(audio: InstrumentPlayback, option: SoundOption) {
  if (!audio.enabled) return;
  if (option.voice === 'drums') {
    audio.playNotes([0, 2, 1, 2].map((note, step) => ({ voice: 'drums', note, velocity: 0.8, offsetMs: step * 180 })));
    return;
  }
  const notes = option.voice === 'piano' ? [60, 64, 67, 72] : stringVoicing(option.voice, { root: 0, quality: 'major' });
  audio.playNotes(notes.map((note, step) => ({ voice: option.voice, note, velocity: 0.75, offsetMs: step * (option.voice === 'piano' ? 140 : 30), durationMs: 900 })));
}

const INSTRUMENTS = [
  { id: 'keys', label: 'Teclas' },
  { id: 'strings', label: 'Cordas' },
  { id: 'drums', label: 'Bateria' },
] as const;
type Instrument = typeof INSTRUMENTS[number]['id'];
const ARTWORK: Record<Instrument, string> = { keys: 'sarau-electric-piano', strings: 'sarau-nylon-strings', drums: 'sarau-drum-machine' };

export function InstrumentsScreen() {
  const theme = usePalette();
  const insets = useSafeAreaInsets();
  const { width, height, fontScale } = useWindowDimensions();
  const { route, go, back } = useRouter();
  const active = route === 'instruments';
  const [instrument, setInstrument] = useState<Instrument>('keys');
  const instrumentScroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const [bpm, setBpm] = useState(92);
  const [showTempo, setShowTempo] = useState(false);
  const [showTake, setShowTake] = useState(false);
  const artwork = usePaletteFor(ARTWORK[instrument]);
  const { kit, prepare, audio, error, recording, takeAudio, takeBusy, toggleRecording, take, playingTake, playTake } = useInstruments();
  // A tomada grava o MIDI (Estúdio) e, se nenhuma outra gravação estiver em curso, o áudio do
  // master (Ajustes → Gravações); a sessão para os dois juntos.
  const master = useMasterRecording();
  const takeStatus = recording ? takeStatusText(takeAudio, master?.path ?? null) : null;
  const library = useLibrary();
  const kitReady = kit === 'ready' || kit === 'demo';
  const sounds = useInstrumentSounds(kitReady);
  const [soundSlot, setSoundSlot] = useState<SoundSlot | null>(null);
  const [pieceLibrary, setPieceLibrary] = useState<number | null>(null);
  const soundState = sounds.state;
  const drumNames = Object.fromEntries(Object.entries(soundState.prefs.drumPieces).map(([piece, sample]) => [piece, sample?.title]));
  const landscape = width > height;
  const horizontal = landscape && width - insets.left - insets.right >= 566;
  const compact = width < 410 || horizontal || fontScale >= 1.3 || Boolean(take);
  const stackedActions = !horizontal && (fontScale >= 1.7
    || fontScale >= 1.3 && (width < 385 || Boolean(take))
    || Boolean(take) && width < 365);
  const previousLandscape = useRef(landscape);

  useLayoutEffect(() => {
    const rotated = previousLandscape.current !== landscape;
    previousLandscape.current = landscape;
    if (rotated && active && instrument !== 'drums' && audio.enabled) audio.stop();
  }, [active, audio, instrument, landscape]);

  useEffect(() => {
    if (active && kit === 'idle') prepare();
    if (!active) {
      setShowTempo(false);
      setShowTake(false);
      setSoundSlot(null);
      setPieceLibrary(null);
    }
  }, [active, kit, prepare]);

  const selectInstrument = (next: Instrument) => {
    if (next === instrument) return;
    audio.stop();
    instrumentScroll.current?.scrollTo({ y: 0, animated: false });
    setInstrument(next);
  };

  const tabs = <Segmented options={INSTRUMENTS} value={instrument} onChange={selectInstrument} label="Instrumento" />;
  const actions = <View style={[styles.actions, stackedActions && styles.stackedActions]}>
    <ControlButton label={`Ajustar andamento, ${bpm} BPM`} icon="metronome" text={compact ? String(bpm) : `${bpm} BPM`}
      onPress={() => setShowTempo(true)} />
    <ControlButton label={recording ? 'Finalizar tomada' : 'Gravar tomada'} icon={recording ? 'stop' : 'record'}
      text={compact ? undefined : recording ? 'Finalizar' : 'Gravar'} color={theme.danger}
      disabled={kit !== 'ready' || playingTake || takeBusy} active={recording} onPress={() => toggleRecording(bpm)} />
    {take ? <ControlButton label="Abrir tomada MIDI" icon="library"
      active={playingTake} onPress={() => setShowTake(true)} /> : null}
  </View>;

  return (
    <Screen palette={artwork} glowHeight={height < 480 ? 145 : 270}>
      {horizontal ? <GlassSurface style={[styles.landscapeBar, {
        marginTop: insets.top + 4, marginLeft: insets.left + 12, marginRight: insets.right + 12,
      }]}>
        <ControlButton label="Voltar" icon="back" onPress={back} />
        <View style={styles.landscapeTabs}>{tabs}</View>
        {actions}
      </GlassSurface> : <TopBar title="Instrumentos" compact={compact}
        stackedActions={stackedActions}
        subtitle={takeStatus?.short ?? (kit === 'demo' ? 'Demonstração sem áudio' : undefined)}
        right={actions} />}
      <ScrollView ref={instrumentScroll} keyboardShouldPersistTaps="handled" style={{ marginBottom: insets.bottom }} contentContainerStyle={[styles.content, {
        paddingLeft: insets.left + 12, paddingRight: insets.right + 12, paddingBottom: 16,
      }]}>
        {horizontal ? null : tabs}
        {kit === 'loading' || kit === 'idle' ? <View style={[styles.state, { backgroundColor: theme.surface }]}>
          <ActivityIndicator color={theme.accent} />
          <Text accessibilityLiveRegion="polite" style={{ color: theme.muted }}>Preparando timbres…</Text>
        </View> : kit === 'failed' || kit === 'unavailable' ? <View style={[styles.state, { backgroundColor: theme.surface }]}>
          <Text accessibilityLiveRegion="polite" style={{ color: theme.ink }}>
            {kit === 'failed' ? 'Os timbres não carregaram.' : 'Instrumentos precisam do motor de áudio nativo.'}
          </Text>
          {kit === 'failed' ? <ControlButton label="Tentar carregar os timbres novamente" text="Tentar novamente" onPress={prepare} /> : null}
        </View> : null}
        {error ? <Text accessibilityLiveRegion="polite" style={[styles.error, { color: theme.danger }]}>{error}</Text> : null}
        {takeStatus?.note ? <Text accessibilityLiveRegion="polite" style={[styles.error, { color: theme.muted }]}>{takeStatus.note}</Text> : null}
        {INSTRUMENTS.map(({ id }) => {
          const visible = id === instrument;
          const playing = active && visible;
          return (
            <View key={id} style={!visible && styles.hidden} pointerEvents={playing ? 'auto' : 'none'}
              accessibilityElementsHidden={!playing} importantForAccessibility={playing ? 'auto' : 'no-hide-descendants'}>
              {id === 'drums' ? <DrumInstrument audio={audio} bpm={bpm} active={playing}
                  soundButton={<SoundButton slot="drums" state={soundState} compact={compact} onPress={() => setSoundSlot('drums')} />}
                  tone={piece => <ToneControls slot="drums" selectedPiece={piece} tweak={soundState.prefs.tweaks.drums}
                    onChange={tweak => sounds.controller.setTweak('drums', tweak)} />}
                  sampleNames={drumNames} sampleBusy={soundState.drumBusy || !kitReady}
                  onChooseSample={piece => setPieceLibrary(piece)}
                  onResetSample={piece => void sounds.controller.resetDrumPiece(piece)} />
                : <MelodicInstrument kind={id} audio={audio} bpm={bpm} active={playing}
                  voice={id === 'strings' && soundState.prefs.choices.strings.voice !== 'piano' && soundState.prefs.choices.strings.voice !== 'drums'
                    ? soundState.prefs.choices.strings.voice : 'nylon'}
                  soundButton={<SoundButton slot={id} state={soundState} compact={width < 430} onPress={() => setSoundSlot(id)} />}
                  tone={<ToneControls slot={id} tweak={soundState.prefs.tweaks[id]} onChange={tweak => sounds.controller.setTweak(id, tweak)} />} />}
            </View>
          );
        })}
      </ScrollView>
      {active && showTake && take ? <Sheet visible title="Tomada MIDI" heightRatio={horizontal ? 0.64 : 0.38}
        onClose={() => setShowTake(false)}>
        <ScrollView contentContainerStyle={styles.takeSheet}>
          <InstrumentTakeCard showTitle={false} onStudio={() => {
            setShowTake(false);
            go('studio');
          }} />
        </ScrollView>
      </Sheet> : null}
      {active && soundSlot ? <SoundBrowser slot={soundSlot} state={soundState} controller={sounds.controller} kitReady={kitReady}
        onClose={() => setSoundSlot(null)} onPreviewSynth={option => previewSynth(audio, option)} /> : null}
      {active && pieceLibrary !== null ? <Sheet visible title={`Som de ${DRUM_PIECES[pieceLibrary].name}`} heightRatio={horizontal ? 0.92 : 0.84}
        onClose={() => setPieceLibrary(null)}>
        <LibraryPanel key={pieceLibrary} compact={horizontal} acervoOnly samplesOnly
          targets={[{ id: 'piece', label: DRUM_PIECES[pieceLibrary].name, accessibilityLabel: `Usar como ${DRUM_PIECES[pieceLibrary].name}` }]}
          onPick={track => {
            const piece = pieceLibrary;
            setPieceLibrary(null);
            void sounds.controller.assignDrumPiece(piece, library.trackSource(track), track.title);
          }} />
      </Sheet> : null}
      {active && showTempo ? <Sheet visible title="Andamento" heightRatio={compact ? 0.74 : 0.42} onClose={() => setShowTempo(false)}>
        <View style={styles.tempo}>
          <Text style={[styles.bpm, { color: theme.ink }]}>{bpm} BPM</Text>
          <Fader label="Andamento" orientation="horizontal" value={bpm} min={45} max={180} onChange={value => setBpm(Math.round(value))} valueText={`${bpm} BPM`} />
        </View>
      </Sheet> : null}
    </Screen>
  );
}

/** Estado da tomada em curso: subtítulo curto e, quando ela grava só o MIDI, uma nota explicando. */
function takeStatusText(audio: TakeAudioStart | null, masterPath: string | null): { short: string; note?: string } {
  if (!audio) return { short: 'Gravando a tomada' };
  if (audio.kind === 'recording' && audio.path === masterPath) return { short: 'Gravando a tomada (MIDI e áudio)' };
  if (audio.kind === 'midi-only') {
    return { short: 'Gravando só o MIDI', note: 'Outra gravação de áudio já estava em curso: a tomada grava só o MIDI e não mexe nela.' };
  }
  if (audio.kind === 'failed') return { short: 'Gravando só o MIDI' };
  return { short: 'Gravando só o MIDI', note: 'O áudio da tomada foi parado; o MIDI continua gravando até Finalizar.' };
}

export function InstrumentTakeCard({ onStudio, showTitle = true }: { onStudio?: () => void; showTitle?: boolean }) {
  const theme = usePalette();
  const { take, recording, playingTake, takeError, playTake } = useInstruments();
  const exportInProgress = useRef(false);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<{ takeId: number; message: string } | null>(null);
  if (!take) return null;

  const exportMidi = async () => {
    if (exportInProgress.current) return;
    exportInProgress.current = true;
    setExporting(true);
    setExportError(null);
    try {
      if (!await isAvailableAsync()) {
        setExportError({ takeId: take.id, message: 'O compartilhamento de arquivos está indisponível neste dispositivo.' });
        return;
      }
      const file = new File(Paths.cache, `sarau-tomada-${take.createdAt}-${take.id}.mid`);
      file.create({ overwrite: true });
      await file.write(encodeInstrumentMidi(take.notes, take.bpm ?? 120));
      await shareAsync(file.uri, {
        dialogTitle: 'Exportar tomada MIDI',
        ...(Platform.OS === 'android' ? { mimeType: 'audio/midi' } : {}),
      });
    } catch {
      setExportError({ takeId: take.id, message: 'Não foi possível exportar a tomada. Tente novamente.' });
    } finally {
      exportInProgress.current = false;
      setExporting(false);
    }
  };

  const exportLabel = exporting ? 'Preparando MIDI…' : 'Exportar MIDI';
  return (
    <View style={[styles.take, { backgroundColor: theme.surface, borderColor: theme.border }]}>
      <View style={styles.takeRow}>
        <View style={styles.takeText}>
          {showTitle ? <Text style={[styles.takeTitle, { color: theme.ink }]}>Tomada MIDI</Text> : null}
          <Text style={{ color: theme.muted }}>{take.notes.length} {take.notes.length === 1 ? 'nota' : 'notas'} · sessão atual</Text>
        </View>
        <View style={styles.takeActions}>
          <ControlButton label={playingTake ? 'Parar tomada' : 'Tocar tomada'} icon={playingTake ? 'stop' : 'play'}
            onPress={playTake} active={playingTake} disabled={recording} />
          <ControlButton label={exportLabel} text={exportLabel} onPress={exportMidi} disabled={exporting} />
          {onStudio ? <ControlButton label="Abrir tomada no Estúdio" icon="studio" onPress={onStudio} /> : null}
        </View>
      </View>
      {takeError ? <Text selectable accessibilityLiveRegion="polite" style={[styles.error, { color: theme.danger }]}>{takeError}</Text> : null}
      {exportError?.takeId === take.id ? <Text accessibilityLiveRegion="polite" style={[styles.error, { color: theme.danger }]}>{exportError.message}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  content: { gap: 10, paddingTop: 8, width: '100%', maxWidth: 1000, alignSelf: 'center' },
  hidden: { display: 'none' },
  actions: { flexDirection: 'row', gap: 5 },
  stackedActions: { justifyContent: 'flex-end' },
  landscapeBar: { minHeight: 52, borderRadius: 14, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 6, paddingVertical: 3 },
  landscapeTabs: { flex: 1, maxWidth: 530, marginHorizontal: 'auto' },
  state: { borderRadius: 14, padding: 14, flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  error: { paddingHorizontal: 6, fontSize: 13 },
  tempo: { padding: 18, gap: 8 },
  bpm: { fontSize: 24, fontWeight: '800', fontVariant: ['tabular-nums'] },
  takeSheet: { padding: 12 },
  take: { gap: 8, padding: 10, borderWidth: StyleSheet.hairlineWidth, borderRadius: 13 },
  takeRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
  takeText: { flexGrow: 1, flexBasis: 110, gap: 2 },
  takeActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  takeTitle: { fontSize: 15, fontWeight: '800' },
});
