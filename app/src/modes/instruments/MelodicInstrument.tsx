import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AppState, Platform, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions, type GestureResponderEvent } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ControlButton } from '../../ui/controls';
import { Sheet } from '../../ui/sheet';
import { usePalette } from '../../vendor/vitrola/primitives';
import { FitSegmented } from './FitSegmented';
import { KeybedCase, KeycapArtwork, keybedPlayableWidth } from './KeybedArtwork';
import {
  KEYBED_RANGES, keybedGeometry, keybedRange, keysToolbarMetrics, keysToolbarRows, portraitKeybeds, type NarrowKeybedRange,
} from './keybed-layout';
import { PerformanceOptions, PerformanceSheet } from './PerformanceOptions';
import { StringDeckBackdrop, StringLaneArtwork } from './StringDeckArtwork';
import type { InstrumentPlayback } from './instrument-playback';
import { arpeggioSteps, chordBank, chordFromNotes, chordLabel, chordSet, degreeLabel, keyboardChord, noteName, notesInOctave, stringVoicing, TONES,
  type ArpeggioPattern, type Chord, type KeyMode, type Scale, type StringVoice } from './melodic-theory';
import {
  AUTOPLAY_PATTERNS, autoplayBar, barMs, beatSubdivision, dynamicVelocity, stringPhrasePlan,
  type AutoplayPattern, type BeatDivision, type Dynamics, type StrumDirection, type StrumSpread,
} from './performance-settings';

const SCALES = [
  { id: 'chromatic', label: 'Cromática' }, { id: 'major', label: 'Maior' },
  { id: 'minor', label: 'Menor' }, { id: 'pentatonic', label: 'Pentatônica' },
] as const;
const KEY_MODES = [{ id: 'major', label: 'Maior' }, { id: 'minor', label: 'Menor' }] as const;
const KEY_ACTIONS = [
  { id: 'notes', label: 'Notas' }, { id: 'chords', label: 'Acordes' }, { id: 'arpeggio', label: 'Arpejo' },
] as const;
const QUALITIES = [
  { id: 'major', label: 'Maior' }, { id: 'minor', label: 'Menor' },
  { id: 'diminished', label: 'Diminuto' }, { id: 'dominant7', label: 'Sétima dominante' },
  { id: 'major7', label: 'Sétima maior' }, { id: 'minor7', label: 'Menor com sétima' },
  { id: 'sus2', label: 'Sus2' }, { id: 'sus4', label: 'Sus4' },
] as const;
const ARPEGGIO_PATTERNS = [
  { id: 'up', label: 'Subindo' }, { id: 'down', label: 'Descendo' }, { id: 'upDown', label: 'Sobe e desce' },
] as const;
const ARPEGGIO_OCTAVES = [{ id: '1', label: '1 oitava' }, { id: '2', label: '2 oitavas' }] as const;
const DYNAMICS_OPTIONS = [
  { id: 'responsive', label: 'Natural' }, { id: 'soft', label: 'Suave' }, { id: 'strong', label: 'Forte' },
] as const;
const DIVISION_OPTIONS = [
  { id: 'quarter', label: 'Semínima' }, { id: 'eighth', label: 'Colcheia' }, { id: 'sixteenth', label: 'Semicolcheia' },
] as const;
const STRUM_DIRECTIONS = [
  { id: 'down', label: 'Graves → Agudos' }, { id: 'up', label: 'Agudos → Graves' },
] as const;
const STRUM_SPREADS = [
  { id: 'tight', label: 'Rápido' }, { id: 'natural', label: 'Natural' }, { id: 'open', label: 'Lento' },
] as const;

type KeyAction = typeof KEY_ACTIONS[number]['id'];
type Panel = 'tone' | 'scale' | 'custom' | 'performance' | null;
type Hit = {
  id: number; notes: readonly number[]; name: string; label: string;
  left: number; width: number; height: number;
  black?: boolean; muted?: boolean; tonic?: boolean;
};
type Owner = { hit: number; sounding: number[] };
type StringPhrase = { startedAt: number; strikes: readonly { lane: number; at: number }[] };
const STRIKE_LIGHT_MS = 105;

export function MelodicInstrument({ kind, audio, bpm, active, voice: stringVoice = 'nylon', soundButton, tone, keysSpace }: {
  kind: 'keys' | 'strings'; audio: InstrumentPlayback; bpm: number; active: boolean;
  /** Altura livre para a barra e os teclados (retrato): sobra vira uma segunda oitava. */
  keysSpace?: number;
  /** Voz das Cordas (vem do som escolhido). */
  voice?: StringVoice;
  /** Botão "Som" (seletor de timbres). */
  soundButton?: ReactNode;
  /** Ajustes de timbre mostrados na folha de execução. */
  tone?: ReactNode;
}) {
  const theme = usePalette();
  const { width, height, fontScale } = useWindowDimensions();
  const { bottom, left, right } = useSafeAreaInsets();
  const landscape = width > height;
  const [panel, setPanel] = useState<Panel>(null);
  const [root, setRoot] = useState(0);
  const [scale, setScale] = useState<Scale>('chromatic');
  const [octave, setOctave] = useState(4);
  const [keyAction, setKeyAction] = useState<KeyAction>('notes');
  const [dynamics, setDynamics] = useState<Dynamics>('responsive');
  const [sustain, setSustain] = useState(false);
  const [division, setDivision] = useState<BeatDivision>(kind === 'keys' ? 'sixteenth' : 'eighth');
  const [direction, setDirection] = useState<StrumDirection>('down');
  const [spread, setSpread] = useState<StrumSpread>('natural');
  const [keybedWidth, setKeybedWidth] = useState(0);
  const [keyToolbarHeight, setKeyToolbarHeight] = useState(96);
  const [held, setHeld] = useState<Readonly<Record<string, readonly number[]>>>({});
  const [preferredKeyRange, setPreferredKeyRange] = useState<NarrowKeybedRange>('lower');
  const [keyMode, setKeyMode] = useState<KeyMode>('major');
  const voice = stringVoice;
  const [arpeggioPattern, setArpeggioPattern] = useState<ArpeggioPattern>('up');
  const [arpeggioOctaves, setArpeggioOctaves] = useState<'1' | '2'>('1');
  const [autoplay, setAutoplay] = useState<AutoplayPattern>('off');
  const [autoplaying, setAutoplaying] = useState(false);
  const [stringToolbarHeight, setStringToolbarHeight] = useState(44);
  const [chordIndex, setChordIndex] = useState(0);
  const [stringPhrase, setStringPhrase] = useState<StringPhrase>();
  const [customs, setCustoms] = useState<Partial<Record<number, Chord>>>({});
  const [draftChord, setDraftChord] = useState<Chord>({ root: 0, quality: 'major' });
  const chords = useMemo(() => chordSet(root, keyMode, customs), [root, keyMode, customs]);
  const diatonic = useMemo(() => chordBank(root, keyMode), [root, keyMode]);
  const chord = chords[chordIndex];
  const strings = useMemo(() => stringVoicing(voice, chord), [voice, chord]);
  const compact = landscape && height < 500;
  const keyboardRange = keybedRange(keybedPlayableWidth(keybedWidth, compact), preferredKeyRange);
  const toolbarRows = keysToolbarRows(width - left - right - 24, fontScale);
  const toolbar = keysToolbarMetrics(fontScale);
  const portrait = !landscape && keysSpace ? portraitKeybeds(keysSpace - keyToolbarHeight - 8 - (keyboardRange !== 'all' ? 52 : 0)) : null;
  const dualKeybed = portrait?.rows === 2;
  const keyboardHeight = compact
    ? Math.min(220, Math.max(132, height - 139 - keyToolbarHeight))
    : portrait ? portrait.keyHeight : Math.min(322, Math.max(180, height * 0.37));
  // Duas oitavas: a de baixo vai até 4 (a de cima, 5, é o topo do kit).
  const lowerOctave = dualKeybed ? Math.min(octave, 4) : octave;
  const maxOctave = dualKeybed ? 4 : 5;
  const heldNotes = useMemo(() => new Set(Object.values(held).flat()), [held]);
  const updateHeld = (id: string, notes: readonly number[]) => setHeld(current => {
    const previous = current[id] ?? [];
    if (previous.length === notes.length && previous.every((note, index) => note === notes[index])) return current;
    return { ...current, [id]: notes };
  });
  const stringHeight = compact
    ? Math.min(198, Math.max(124, height - bottom - 154 - stringToolbarHeight))
    : Math.max(142, Math.min(300, (width - left - right - 32) / 1.3, height * 0.36));
  const scaleLabel = SCALES.find(option => option.id === scale)?.label;

  useLayoutEffect(() => {
    if (!active) {
      setPanel(null);
    }
    setStringPhrase(undefined);
  }, [active, landscape]);

  const keyboardHits = (available: number, keyOctave: number): Hit[] => {
    const scaleNotes = new Set(notesInOctave(keyOctave, root, scale));
    return keybedGeometry(notesInOctave(keyOctave, 0, 'chromatic'), available, keyboardRange).map(({ pitch, black, left, width }) => {
      const muted = !scaleNotes.has(pitch);
      const notes = keyAction === 'notes' ? [pitch] : keyboardChord(pitch, root, scale);
      // Acordes/Arpejo: a tecla mostra o acorde que toca ("Lám") e o leitor diz "Acorde Lá menor".
      const chord = keyAction === 'notes' || muted ? null : chordFromNotes(notes);
      return {
        id: pitch, notes, black, muted, tonic: pitch % 12 === root,
        name: chord ? chordLabel(chord) : noteName(pitch, false),
        label: chord ? `${keyAction === 'arpeggio' ? 'Arpejo de' : 'Acorde'} ${chordLabel(chord, true)}` : noteName(pitch),
        left, width, height: black ? keyboardHeight * 0.61 : keyboardHeight,
      };
    });
  };

  const stringHits = (available: number): Hit[] => strings.map((pitch, index) => {
    const position = strings.length - index;
    return {
      id: index, notes: [pitch], name: noteName(pitch, false), label: `Corda ${position}, ${noteName(pitch)}`,
      left: index * available / strings.length, width: available / strings.length, height: stringHeight,
    };
  });

  const playChord = (next: Chord, style: 'strum' | 'picking') => {
    if (!active || !audio.enabled) return;
    const plan = stringPhrasePlan(stringVoicing(voice, next), { style, bpm, division, dynamics, direction, spread });
    const accepted = audio.playNotes(plan.map(({ note, velocity, offsetMs, durationMs }) => ({
      voice, note, velocity, offsetMs, durationMs,
    })));
    if (accepted) setStringPhrase({
      startedAt: performance.now(),
      strikes: plan.map(({ lane, offsetMs }) => ({ lane, at: offsetMs })),
    });
  };

  const openCustom = () => {
    setDraftChord(chord);
    setPanel('custom');
  };

  // Padrão automático: um compasso por vez no acorde atual, até parar ou trocar de modo.
  const autoplayChord = useRef(chord);
  autoplayChord.current = chord;
  const autoplaySettings = useRef({ voice, bpm, dynamics, spread });
  autoplaySettings.current = { voice, bpm, dynamics, spread };
  useEffect(() => {
    if (!autoplaying || autoplay === 'off' || !active || !audio.enabled) {
      if (autoplaying && (!active || autoplay === 'off')) setAutoplaying(false);
      return;
    }
    let cancelled = false;
    const playBar = () => {
      if (cancelled) return;
      const settings = autoplaySettings.current;
      const bar = autoplayBar(stringVoicing(settings.voice, autoplayChord.current), autoplay, settings.bpm, settings.dynamics, settings.spread);
      const accepted = audio.playNotes(bar.map(({ note, velocity, offsetMs, durationMs }) => ({ voice: settings.voice, note, velocity, offsetMs, durationMs })));
      if (!accepted) { setAutoplaying(false); return; }
      setStringPhrase({ startedAt: performance.now(), strikes: bar.map(({ lane, offsetMs }) => ({ lane, at: offsetMs })) });
    };
    playBar();
    const timer = setInterval(playBar, barMs(bpm));
    return () => { cancelled = true; clearInterval(timer); };
  }, [active, audio, autoplay, autoplaying, bpm]);
  const toggleAutoplay = () => {
    if (autoplaying) { setAutoplaying(false); audio.stop(); }
    else setAutoplaying(true);
  };
  const rootLabel = `Tom, ${TONES[root]}`;
  const performanceButton = <ControlButton label={kind === 'keys' ? 'Configurar execução das teclas' : 'Configurar execução das cordas'}
    icon="mixer" onPress={() => setPanel('performance')} />;
  const stringActions = kind === 'strings' && (
    <View style={styles.toolbar}>
      {autoplay === 'off' ? <>
        <ControlButton label="Rasguear acorde" text="Rasguear" primary disabled={!audio.enabled} onPress={() => playChord(chord, 'strum')} />
        <ControlButton label="Dedilhar acorde" text="Dedilhar" disabled={!audio.enabled} onPress={() => playChord(chord, 'picking')} />
      </> : <ControlButton label={autoplaying ? 'Parar padrão automático' : `Tocar padrão automático, ${AUTOPLAY_PATTERNS.find(p => p.id === autoplay)?.label}`}
        text={autoplaying ? 'Parar padrão' : 'Tocar padrão'} icon={autoplaying ? 'stop' : 'play'} primary={!autoplaying} active={autoplaying}
        disabled={!audio.enabled} onPress={toggleAutoplay} />}
      <ControlButton label={`Editar o acorde ${chordLabel(chord, true)}`} text="Editar acorde" onPress={openCustom} />
      {performanceButton}
    </View>
  );

  const flexButton = (basis: number) => [styles.flexButton, { flexBasis: basis }];
  const toneButton = <ControlButton label={rootLabel} text={`Tom · ${TONES[root]}`} onPress={() => setPanel('tone')} style={flexButton(toolbar.tone)} />;
  const scaleButton = <ControlButton label={`Escala, ${scaleLabel}`} text={scaleLabel} onPress={() => setPanel('scale')} style={flexButton(toolbar.scale)} />;
  const octaveControl = (
    <View style={styles.register}>
      <ControlButton label="Oitava abaixo" text="−" disabled={lowerOctave <= 2} onPress={() => setOctave(Math.max(2, lowerOctave - 1))} />
      <Text style={[styles.octaveText, { color: theme.muted }]} accessibilityLabel={dualKeybed ? `Oitavas ${lowerOctave} e ${lowerOctave + 1}` : `Oitava ${octave}`}>
        {dualKeybed ? `${lowerOctave}–${lowerOctave + 1}` : octave}
      </Text>
      <ControlButton label="Oitava acima" text="+" disabled={lowerOctave >= maxOctave} onPress={() => setOctave(Math.min(maxOctave, lowerOctave + 1))} />
    </View>
  );
  const sustainButton = <ControlButton label={sustain ? 'Desligar pedal de sustain' : 'Ligar pedal de sustain'}
    text="Sustain" active={sustain && keyAction !== 'arpeggio'} disabled={keyAction === 'arpeggio'}
    onPress={() => setSustain(value => !value)} style={toolbarRows === 'triple' ? flexButton(toolbar.sustain) : undefined} />;
  const keyActions = (
    <View style={toolbarRows === 'triple' ? undefined : [styles.grow, { minWidth: toolbar.actions }]}>
      <FitSegmented label="Execução do teclado" options={KEY_ACTIONS} value={keyAction} onChange={setKeyAction} />
    </View>
  );

  return (
    <View style={styles.root}>
      {kind === 'keys' ? (
        <>
          <View style={styles.toolbarBlock} onLayout={event => setKeyToolbarHeight(event.nativeEvent.layout.height)}>
            {toolbarRows === 'single' ? (
              <View style={styles.row}>{toneButton}{scaleButton}{octaveControl}{sustainButton}{soundButton}{performanceButton}{keyActions}</View>
            ) : toolbarRows === 'double' ? <>
              <View style={styles.row}>{toneButton}{scaleButton}{octaveControl}{sustainButton}</View>
              <View style={styles.row}>{soundButton}{performanceButton}{keyActions}</View>
            </> : <>
              <View style={styles.row}>{toneButton}{scaleButton}</View>
              <View style={styles.row}>{octaveControl}{sustainButton}{soundButton}{performanceButton}</View>
              {keyActions}
            </>}
          </View>
          {keyboardRange !== 'all' ? (
            <View style={styles.toolbar}>
              {KEYBED_RANGES.map(({ id, label }) => (
                <ControlButton key={id} label={`Mostrar teclas de ${label}`} text={label} active={id === keyboardRange}
                  onPress={() => setPreferredKeyRange(id)} style={styles.keyRangeOption} />
              ))}
            </View>
          ) : null}
          <View style={styles.keybeds} onLayout={event => {
            const measured = event.nativeEvent.layout.width;
            if (measured > 0) setKeybedWidth(measured);
          }}>
            {(dualKeybed ? [lowerOctave + 1, lowerOctave] : [lowerOctave]).map(keyOctave => (
              <PlayableSurface
                key={`keys-${keyOctave}-${root}-${scale}-${keyAction}-${keyboardHeight}-${keyboardRange}-${arpeggioPattern}-${arpeggioOctaves}`}
                active={active} audio={audio} voice="piano" compact={compact} height={keyboardHeight}
                hitsForWidth={available => keyboardHits(available, keyOctave)}
                arpeggio={keyAction === 'arpeggio'} arpeggioPattern={arpeggioPattern} arpeggioOctaves={Number(arpeggioOctaves)}
                bpm={bpm} division={division} dynamics={dynamics}
                sustain={sustain && keyAction !== 'arpeggio'}
                echo={keyAction === 'notes' ? undefined : heldNotes}
                onHeld={keyAction === 'notes' ? undefined : notes => updateHeld(String(keyOctave), notes)} />
            ))}
          </View>
        </>
      ) : (
        <>
          <View style={styles.toolbar} onLayout={event => setStringToolbarHeight(event.nativeEvent.layout.height)}>
            {soundButton}
            <ControlButton label={rootLabel} text={TONES[root]} onPress={() => setPanel('tone')} />
            <View style={[styles.stringMode, { width: 164 + Math.max(0, fontScale - 1) * 70 }]}>
              <FitSegmented label="Modo do tom" options={KEY_MODES} value={keyMode} onChange={setKeyMode} />
            </View>
            {compact ? stringActions : null}
          </View>
          <View style={styles.chords} accessibilityLabel="Acordes">
            {chords.map((item, index) => {
              const selected = index === chordIndex;
              const label = chordLabel(item, true);
              const isCustom = Boolean(customs[index]);
              const degree = index < 7 && !isCustom ? degreeLabel(index, item) : index === 7 && !isCustom ? 'V7' : '★';
              return (
                <Pressable key={index} accessibilityRole="button" accessibilityLabel={`Acorde ${label}${isCustom ? ', personalizado' : ''}`}
                  accessibilityHint="Toca o acorde e atualiza as notas das cordas"
                  accessibilityState={{ selected }}
                  onPress={() => {
                    setChordIndex(index);
                    if (autoplay !== 'off') { if (!autoplaying) setAutoplaying(true); }
                    else playChord(item, 'strum');
                  }}
                  style={({ pressed }) => [styles.chord, {
                    flexBasis: landscape ? '11%' : '21%',
                    backgroundColor: selected ? theme.accent : pressed ? theme.elevated : theme.surface,
                    borderColor: selected ? theme.accent : theme.border,
                  }]}>
                  <Text numberOfLines={1} style={[styles.chordLabel, { color: selected ? theme.accentInk : theme.ink }]}>
                    {chordLabel(item)}
                  </Text>
                  <Text numberOfLines={1} style={[styles.degree, { color: selected ? theme.accentInk : theme.muted }]}>{degree}</Text>
                </Pressable>
              );
            })}
          </View>
          <PlayableSurface
            active={active} audio={audio} voice={voice} compact={compact} height={stringHeight} hitsForWidth={stringHits} bpm={bpm}
            division={division} dynamics={dynamics} resetKey={`${chord.root}-${chord.quality}`} stringPhrase={stringPhrase} />
          {compact ? null : stringActions}
        </>
      )}
      {active && panel === 'performance' ? <PerformanceSheet title={kind === 'keys' ? 'Execução das teclas' : 'Execução das cordas'}
        onClose={() => setPanel(null)}>
        <PerformanceOptions title="Dinâmica" options={DYNAMICS_OPTIONS} value={dynamics} onChange={setDynamics} />
        {kind === 'strings' ? <PerformanceOptions title="Padrão automático" options={AUTOPLAY_PATTERNS} value={autoplay}
          onChange={value => { setAutoplay(value); if (value === 'off' && autoplaying) { setAutoplaying(false); audio.stop(); } }} /> : <>
          <PerformanceOptions title="Padrão do arpejo" options={ARPEGGIO_PATTERNS} value={arpeggioPattern} onChange={setArpeggioPattern} />
          <PerformanceOptions title="Extensão do arpejo" options={ARPEGGIO_OCTAVES} value={arpeggioOctaves} onChange={setArpeggioOctaves} />
        </>}
        <PerformanceOptions title={kind === 'keys' ? 'Divisão do arpejo' : 'Divisão do dedilhado'}
          options={DIVISION_OPTIONS} value={division} onChange={setDivision} />
        {kind === 'strings' ? <>
          <PerformanceOptions title="Direção do rasgueio" options={STRUM_DIRECTIONS} value={direction} onChange={setDirection} />
          <PerformanceOptions title="Velocidade do rasgueio" options={STRUM_SPREADS} value={spread} onChange={setSpread} />
        </> : null}
        {tone}
      </PerformanceSheet> : null}
      {active && panel !== null && panel !== 'performance' ? <Sheet visible onClose={() => setPanel(null)}
        title={panel === 'custom' ? `Acorde ${chordIndex < 7 ? degreeLabel(chordIndex, diatonic[chordIndex]) : 'livre'}` : panel === 'scale' ? 'Escala' : 'Tom'}>
        <ScrollView style={styles.optionsList} contentContainerStyle={styles.optionsContent}>
          {panel === 'scale' ? SCALES.map(option => (
            <ControlButton key={option.id} label={option.label} text={option.label} active={scale === option.id}
              onPress={() => { setScale(option.id); setPanel(null); }} />
          )) : panel === 'custom' ? (
            <>
              <Text style={[styles.optionTitle, { color: theme.ink }]}>Fundamental</Text>
              <ToneGrid value={draftChord.root} onChange={value => setDraftChord(current => ({ ...current, root: value }))} />
              <Text style={[styles.optionTitle, { color: theme.ink }]}>Tipo de acorde</Text>
              <View style={styles.toolbar}>{QUALITIES.map(option => (
                <ControlButton key={option.id} active={draftChord.quality === option.id}
                  label={option.label} text={option.label} onPress={() => {
                    setDraftChord(current => ({ ...current, quality: option.id }));
                  }} />
              ))}</View>
              <View style={styles.toolbar}>
                {customs[chordIndex] ? <ControlButton label={`Voltar ao acorde do tom, ${chordLabel(diatonic[chordIndex], true)}`}
                  text={`Voltar a ${chordLabel(diatonic[chordIndex])}`}
                  onPress={() => { setCustoms(current => { const next = { ...current }; delete next[chordIndex]; return next; }); setPanel(null); }} /> : null}
                <ControlButton label="Ouvir o acorde editado" text="Ouvir" icon="play" disabled={!audio.enabled}
                  onPress={() => playChord(draftChord, 'strum')} />
                <ControlButton label="Salvar acorde" text="Salvar acorde" primary
                  onPress={() => { setCustoms(current => ({ ...current, [chordIndex]: draftChord })); setPanel(null); }} />
              </View>
            </>
          ) : <ToneGrid value={root} onChange={value => { setRoot(value); setPanel(null); }} />}
        </ScrollView>
      </Sheet> : null}
    </View>
  );
}

function ToneGrid({ value, onChange }: { value: number; onChange: (root: number) => void }) {
  return (
    <View style={styles.tones}>
      {TONES.map((tone, pitch) => (
        <ControlButton key={tone} label={tone} text={tone} active={pitch === value}
          onPress={() => onChange(pitch)} style={styles.tone} />
      ))}
    </View>
  );
}

function PlayableSurface({ active, audio, voice, height, hitsForWidth, compact, bpm, division, dynamics, sustain = false,
  arpeggio = false, arpeggioPattern = 'up', arpeggioOctaves = 1, resetKey, stringPhrase, echo, onHeld }: {
  active: boolean;
  audio: InstrumentPlayback; voice: 'piano' | StringVoice; height: number; hitsForWidth: (width: number) => Hit[];
  compact: boolean; bpm: number; division: BeatDivision; dynamics: Dynamics; sustain?: boolean;
  arpeggio?: boolean; arpeggioPattern?: ArpeggioPattern; arpeggioOctaves?: number; resetKey?: string; stringPhrase?: StringPhrase;
  /** Notas do acorde segurado (em qualquer teclado): as teclas delas acendem de leve. */
  echo?: ReadonlySet<number>;
  /** Avisa as notas que as teclas seguradas tocam (para `echo`). */
  onHeld?: (notes: readonly number[]) => void;
}) {
  const theme = usePalette();
  const [width, setWidth] = useState(0);
  const [pressed, setPressed] = useState<Set<number>>(() => new Set());
  const [struck, setStruck] = useState<Set<number>>(() => new Set());
  const [accessibilityStrike, setAccessibilityStrike] = useState<number>();
  const accessibilityStrikeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const touches = useRef(new Set<number>());
  const origin = useRef<{ x: number; y: number } | null>(null);
  const owners = useRef(new Map<number, Owner>());
  const notes = useRef(new Map<number, number>());
  const sustained = useRef(new Set<number>());
  const audioRef = useRef(audio);
  audioRef.current = audio;
  const enabled = active && audio.enabled;
  const hits = width > 0 ? hitsForWidth(width) : [];
  const hitsRef = useRef(hits);
  hitsRef.current = hits;
  const onHeldRef = useRef(onHeld);
  onHeldRef.current = onHeld;
  useEffect(() => {
    onHeldRef.current?.(hitsRef.current.filter(hit => pressed.has(hit.id) && !hit.muted).flatMap(hit => hit.notes));
  }, [pressed]);
  useEffect(() => () => onHeldRef.current?.([]), []);

  useLayoutEffect(() => {
    setStruck(current => current.size ? new Set() : current);
    if (!enabled || !stringPhrase) return;
    const elapsed = performance.now() - stringPhrase.startedAt;
    const timers: ReturnType<typeof setTimeout>[] = [];
    for (const { lane, at } of stringPhrase.strikes) {
      if (elapsed >= at + STRIKE_LIGHT_MS) continue;
      timers.push(setTimeout(() => setStruck(current => new Set(current).add(lane)), Math.max(0, at - elapsed)));
      timers.push(setTimeout(() => setStruck(current => {
        const next = new Set(current);
        next.delete(lane);
        return next;
      }), at + STRIKE_LIGHT_MS - elapsed));
    }
    return () => timers.forEach(clearTimeout);
  }, [enabled, stringPhrase]);

  useLayoutEffect(() => {
    setAccessibilityStrike(undefined);
    return () => clearTimeout(accessibilityStrikeTimer.current);
  }, [enabled, voice, width, height, resetKey]);

  useLayoutEffect(() => {
    if (!enabled) {
      setPressed(current => current.size ? new Set() : current);
      return;
    }
    const release = () => {
      for (const note of notes.current.keys()) audioRef.current.noteOff(voice, note);
      for (const note of sustained.current) audioRef.current.noteOff(voice, note);
      touches.current.clear();
      origin.current = null;
      notes.current.clear();
      sustained.current.clear();
      owners.current.clear();
    };
    setPressed(current => current.size ? new Set() : current);
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') return;
      release();
      setPressed(current => current.size ? new Set() : current);
    });
    return () => { subscription.remove(); release(); };
  }, [enabled, voice, width, height, resetKey]);

  useLayoutEffect(() => {
    if (sustain) return;
    for (const note of sustained.current) audioRef.current.noteOff(voice, note);
    sustained.current.clear();
  }, [sustain, voice]);

  const shortPhrase = (hit: Hit, velocity: number) => {
    const interval = beatSubdivision(bpm, division);
    const pitches = arpeggio && hit.notes.length > 1 ? arpeggioSteps(hit.notes, arpeggioPattern, arpeggioOctaves) : hit.notes;
    return audio.playNotes(pitches.map((note, step) => ({
      voice, note, velocity, offsetMs: arpeggio ? step * interval : 0, durationMs: arpeggio ? interval * 0.78 : 220,
    })));
  };
  const attack = (note: number, velocity: number) => {
    if (sustained.current.delete(note)) audio.noteOff(voice, note);
    return audio.noteOn(voice, note, velocity);
  };
  const activateHit = (hit: Hit) => {
    if (!enabled || hit.muted) return;
    const velocity = dynamicVelocity(dynamics, 0.85);
    if (sustain) {
      let accepted = false;
      for (const note of hit.notes) {
        if (notes.current.has(note)) accepted = true;
        else if (attack(note, velocity)) {
          sustained.current.add(note);
          accepted = true;
        }
      }
      if (!accepted) return;
    } else if (!shortPhrase(hit, velocity)) return;
    clearTimeout(accessibilityStrikeTimer.current);
    setAccessibilityStrike(hit.id);
    accessibilityStrikeTimer.current = setTimeout(() => setAccessibilityStrike(undefined), STRIKE_LIGHT_MS);
  };
  const finish = (id: number, withPedal = sustain) => {
    const owner = owners.current.get(id);
    if (!owner) return;
    owners.current.delete(id);
    for (const note of owner.sounding) {
      const count = notes.current.get(note) ?? 1;
      if (count === 1) {
        notes.current.delete(note);
        if (withPedal) sustained.current.add(note);
        else audio.noteOff(voice, note);
      } else notes.current.set(note, count - 1);
    }
  };

  const pointHit = (x: number, y: number) => {
    for (let index = hits.length - 1; index >= 0; index--) {
      const hit = hits[index];
      if (x >= hit.left && x < hit.left + hit.width && y >= 0 && y < hit.height) return hit;
    }
  };

  const handleTouch = (event: GestureResponderEvent, starting: boolean) => {
    if (!enabled) return;
    let changed = false;
    for (const touch of event.nativeEvent.changedTouches) {
      if (starting) {
        touches.current.add(touch.identifier);
        origin.current ??= { x: touch.pageX - touch.locationX, y: touch.pageY - touch.locationY };
      }
      if (!origin.current || !touches.current.has(touch.identifier)) continue;
      const y = touch.pageY - origin.current.y;
      const hit = pointHit(touch.pageX - origin.current.x, y);
      const current = owners.current.get(touch.identifier);
      if (current?.hit === hit?.id) continue;
      finish(touch.identifier);
      changed = true;
      if (!hit || hit.muted || hit.notes.length === 0) continue;
      const position = Math.max(0, Math.min(1, y / hit.height));
      const velocity = dynamicVelocity(dynamics, 0.59 + position * 0.34);
      const sounding: number[] = [];
      if (arpeggio) {
        if (!shortPhrase(hit, velocity)) continue;
      } else {
        for (const note of hit.notes) {
          const count = notes.current.get(note) ?? 0;
          if (count > 0 || attack(note, velocity)) {
            notes.current.set(note, count + 1);
            sounding.push(note);
          }
        }
        if (sounding.length === 0) continue;
      }
      owners.current.set(touch.identifier, { hit: hit.id, sounding });
    }
    if (changed) setPressed(new Set(Array.from(owners.current.values(), owner => owner.hit)));
  };

  const endTouch = (event?: GestureResponderEvent) => {
    const released = event ? event.nativeEvent.changedTouches.map(touch => touch.identifier) : [...touches.current];
    for (const id of released) {
      touches.current.delete(id);
      finish(id, Boolean(event) && sustain);
    }
    if (!event) {
      for (const note of sustained.current) audio.noteOff(voice, note);
      sustained.current.clear();
    }
    if (!touches.current.size) origin.current = null;
    setPressed(new Set(Array.from(owners.current.values(), owner => owner.hit)));
  };

  const surface = (
      <View
        onLayout={event => setWidth(event.nativeEvent.layout.width)} pointerEvents="box-only"
        onTouchStart={event => handleTouch(event, true)} onTouchMove={event => handleTouch(event, false)}
        onTouchEnd={endTouch} onTouchCancel={() => endTouch()}
        style={[styles.playable, { height }]}
      >
        {voice !== 'piano' ? <StringDeckBackdrop voice={voice} compact={compact} /> : null}
        {hits.map(hit => {
          const lit = pressed.has(hit.id) || struck.has(hit.id) || accessibilityStrike === hit.id;
          return (
            <View key={hit.id} accessible accessibilityRole="button" accessibilityLabel={hit.label}
              accessibilityState={{ disabled: !enabled || hit.muted }}
              accessibilityActions={Platform.OS === 'android' ? [{ name: 'activate' }] : undefined}
              onAccessibilityTap={Platform.OS === 'ios' ? () => activateHit(hit) : undefined}
              onAccessibilityAction={event => {
                if (event.nativeEvent.actionName === 'activate') activateHit(hit);
              }}
              style={[styles.hit, { left: hit.left, width: hit.width, height: hit.height }]}>
              {voice === 'piano'
                ? <KeycapArtwork black={!!hit.black} muted={!!hit.muted} lit={lit} echo={!lit && Boolean(echo?.has(hit.id))}
                  tonic={!!hit.tonic} note={hit.name} accent={theme.accent} />
                : <StringLaneArtwork voice={voice} index={hit.id} count={hits.length} lit={lit} note={hit.name} accent={theme.accent} />}
            </View>
          );
        })}
      </View>
  );
  return voice === 'piano'
    ? <KeybedCase compact={compact}>{surface}</KeybedCase>
    : <View style={styles.instrumentFrame}>{surface}</View>;
}

const styles = StyleSheet.create({
  root: { gap: 8 },
  toolbar: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 },
  stringMode: { maxWidth: '100%' },
  grow: { flex: 1 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  toolbarBlock: { gap: 6 },
  flexButton: { flexGrow: 1, flexShrink: 1, paddingHorizontal: 8 },
  keybeds: { gap: 8 },
  keyRangeOption: { flex: 1 },
  register: { flexDirection: 'row', gap: 5, alignItems: 'center' },
  octaveText: { minWidth: 13, textAlign: 'center', fontWeight: '800', fontVariant: ['tabular-nums'] },
  chords: { flexDirection: 'row', flexWrap: 'wrap', gap: 4 },
  chord: { flexGrow: 1, minWidth: 44, minHeight: 44, paddingHorizontal: 3, alignItems: 'center', justifyContent: 'center',
    borderRadius: 7, borderCurve: 'continuous', borderWidth: StyleSheet.hairlineWidth },
  chordLabel: { fontSize: 14, fontWeight: '800' },
  degree: { fontSize: 10, fontWeight: '700', marginTop: -1 },
  instrumentFrame: { padding: 3, borderRadius: 16, borderCurve: 'continuous', borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#6A5147', backgroundColor: '#191824' },
  playable: { overflow: 'hidden', borderRadius: 9, borderCurve: 'continuous' },
  hit: { position: 'absolute', top: 0 },
  optionsList: { flex: 1 },
  optionsContent: { padding: 12, gap: 8 },
  optionTitle: { fontSize: 14, fontWeight: '800', marginTop: 4 },
  tones: { flexDirection: 'row', flexWrap: 'wrap', gap: 4 },
  tone: { flexGrow: 1, flexBasis: '14%' },
});
