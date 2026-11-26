import { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { NEUTRAL_PIECE, type VoiceTweak } from '../../engine/instrument-params';
import { ControlButton, Fader } from '../../ui/controls';
import { usePalette } from '../../vendor/vitrola/primitives';
import { DRUM_PIECES } from './drum-pattern';
import { SYNTH_OPTIONS, type SoundSlot } from './sound-catalog';
import type { SoundState } from './sound-controller';

/** Nome do som em uso (para o botão "Som" e para leitores de tela). */
export function soundName(state: SoundState, slot: SoundSlot) {
  const choice = state.prefs.choices[slot];
  if (choice.source === 'acervo') return choice.name;
  return SYNTH_OPTIONS[slot].find(option => option.voice === choice.voice)?.name ?? 'Sarau';
}

/** Botão da barra: mostra o som atual e o progresso de uma troca em curso. */
export function SoundButton({ slot, state, onPress, compact }: { slot: SoundSlot; state: SoundState; onPress(): void; compact?: boolean }) {
  const job = state.jobs[slot];
  const name = soundName(state, slot);
  const text = job ? `${job.phase === 'download' ? `${Math.round(job.fraction * 100)}%` : '…'} ${job.name}` : name;
  return <ControlButton label={job ? `Som: trocando para ${job.name}. Abrir seletor de som` : `Som: ${name}. Abrir seletor de som`}
    icon="library" text={compact ? undefined : text} active={Boolean(job)} onPress={onPress} />;
}

const ATTACKS = [{ id: 'default', label: 'Original', ms: null }, { id: 'soft', label: 'Macio', ms: 35 }, { id: 'slow', label: 'Lento', ms: 160 }] as const;
const RELEASES = [{ id: 'default', label: 'Original', ms: null }, { id: 'short', label: 'Curta', ms: 40 }, { id: 'long', label: 'Longa', ms: 600 }, { id: 'pad', label: 'Muito longa', ms: 1800 }] as const;

/** Volume/ataque/liberação da voz (e por peça na bateria). Aplica com um pequeno atraso ao arrastar. */
export function ToneControls({ slot, tweak, onChange, selectedPiece }: {
  slot: SoundSlot;
  tweak: VoiceTweak;
  onChange(tweak: VoiceTweak): void;
  selectedPiece?: number;
}) {
  const theme = usePalette();
  const [draft, setDraft] = useState(tweak);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef(onChange);
  latest.current = onChange;
  useEffect(() => setDraft(tweak), [tweak]);
  useEffect(() => () => clearTimeout(timer.current), []);
  const update = (next: VoiceTweak, immediate = false) => {
    setDraft(next);
    clearTimeout(timer.current);
    if (immediate) latest.current(next);
    else timer.current = setTimeout(() => latest.current(next), 140);
  };
  const piece = selectedPiece ?? 0;
  const pieceTweak = draft.pieces?.[piece] ?? NEUTRAL_PIECE;
  const setPiece = (patch: Partial<typeof NEUTRAL_PIECE>, immediate = false) => {
    const pieces = Array.from({ length: 8 }, (_, index) => draft.pieces?.[index] ?? { ...NEUTRAL_PIECE });
    pieces[piece] = { ...pieces[piece], ...patch };
    update({ ...draft, pieces }, immediate);
  };
  const percent = (value: number) => `${Math.round(value * 100)}%`;

  return (
    <View style={styles.root}>
      <View style={[styles.group, { borderColor: theme.border, backgroundColor: theme.elevated }]}>
        <Text accessibilityRole="header" style={[styles.title, { color: theme.ink }]}>Volume {slot === 'drums' ? 'do kit' : ''}</Text>
        <Fader label="Volume do instrumento" orientation="horizontal" value={draft.volume} min={0} max={1.5}
          onChange={value => update({ ...draft, volume: Math.round(value * 100) / 100 })} valueText={percent(draft.volume)} />
      </View>
      {slot !== 'drums' ? <>
        <Choice title="Ataque" options={ATTACKS} value={draft.attackMs} onChange={ms => update({ ...draft, attackMs: ms }, true)} />
        <Choice title="Liberação (som depois de soltar)" options={RELEASES} value={draft.releaseMs} onChange={ms => update({ ...draft, releaseMs: ms }, true)} />
      </> : (
        <View style={[styles.group, { borderColor: theme.border, backgroundColor: theme.elevated }]}>
          <Text accessibilityRole="header" style={[styles.title, { color: theme.ink }]}>{DRUM_PIECES[piece].name}</Text>
          <Text style={[styles.caption, { color: theme.muted }]}>Escolha a peça nos pads para ajustar outra.</Text>
          <Fader label={`Volume de ${DRUM_PIECES[piece].name}`} orientation="horizontal" value={pieceTweak.volume} min={0} max={1.5}
            onChange={value => setPiece({ volume: Math.round(value * 100) / 100 })} valueText={percent(pieceTweak.volume)} />
          <View style={styles.row}>
            <ControlButton label={`Afinar ${DRUM_PIECES[piece].name} um semitom abaixo`} text="−" disabled={pieceTweak.tuneSemitones <= -12}
              onPress={() => setPiece({ tuneSemitones: pieceTweak.tuneSemitones - 1 }, true)} />
            <Text accessibilityLiveRegion="polite" style={[styles.tune, { color: theme.ink }]}>
              Afinação {pieceTweak.tuneSemitones > 0 ? '+' : ''}{pieceTweak.tuneSemitones} st
            </Text>
            <ControlButton label={`Afinar ${DRUM_PIECES[piece].name} um semitom acima`} text="+" disabled={pieceTweak.tuneSemitones >= 12}
              onPress={() => setPiece({ tuneSemitones: pieceTweak.tuneSemitones + 1 }, true)} />
            <ControlButton label={`Restaurar volume e afinação de ${DRUM_PIECES[piece].name}`} text="Restaurar"
              onPress={() => setPiece({ ...NEUTRAL_PIECE }, true)} />
          </View>
        </View>
      )}
      <Text style={[styles.caption, { color: theme.muted }]}>
        Reverb e brilho ainda não existem no motor de áudio; estes ajustes mudam o próprio timbre.
      </Text>
    </View>
  );
}

function Choice({ title, options, value, onChange }: {
  title: string;
  options: readonly { id: string; label: string; ms: number | null }[];
  value: number | null;
  onChange(ms: number | null): void;
}) {
  const theme = usePalette();
  return <View style={[styles.group, { borderColor: theme.border, backgroundColor: theme.elevated }]}>
    <Text accessibilityRole="header" style={[styles.title, { color: theme.ink }]}>{title}</Text>
    <View style={styles.row}>
      {options.map(option => <ControlButton key={option.id} label={`${title}: ${option.label}`} text={option.label}
        active={value === option.ms} onPress={() => onChange(option.ms)} style={styles.option} />)}
    </View>
  </View>;
}

const styles = StyleSheet.create({
  root: { gap: 10 },
  group: { gap: 8, padding: 10, borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, borderCurve: 'continuous' },
  title: { fontSize: 14, fontWeight: '800' },
  caption: { fontSize: 12, lineHeight: 16 },
  row: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6 },
  option: { flexGrow: 1 },
  tune: { minWidth: 110, textAlign: 'center', fontWeight: '700', fontVariant: ['tabular-nums'] },
});
