import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View, useColorScheme, useWindowDimensions, type TextInputInstance, type TextInputKeyPressEvent } from 'react-native';
import type { CodeError } from '../sandbox';
import { completions, highlight, offsetOf, type SegmentKind } from './highlight';
import { usePalette } from '../../vendor/vitrola/primitives';

const MONO = Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' });
const FONT = 14;
const LINE = 21;
const GUTTER = 42;

function colors(scheme: 'dark' | 'light'): Record<SegmentKind, string> {
  return scheme === 'dark'
    ? { plain: '#E9E7F5', function: '#8FB8FF', method: '#C9A7FF', mini: '#8FE3B0', string: '#F2D28B', number: '#FFB37A', comment: '#9C99B3', keyword: '#FF9DB8', punct: '#BEBBD3' }
    : { plain: '#1B1A2B', function: '#1F4FB8', method: '#6A35B8', mini: '#16733F', string: '#7A5600', number: '#A1420B', comment: '#5F5C73', keyword: '#A1194A', punct: '#3E3C52' };
}

/**
 * Editor de código: TextInput transparente sobre uma camada de texto realçado (mesma fonte e
 * métricas), números de linha, sublinhado de erro, chips de autocompletar.
 * "Avaliar" pelo botão; ⌘/Ctrl+Enter só onde o React Native reporta modificadores (ver README).
 */
export const CodeEditor = memo(function CodeEditor({ value, onChange, error, onEvaluate, activeRanges }: {
  value: string;
  onChange: (value: string) => void;
  error: CodeError | null;
  onEvaluate: () => void;
  /** Faixas (caracteres) das strings de mini-notação tocando agora, para acender. */
  activeRanges?: { start: number; end: number }[];
}) {
  const theme = usePalette();
  const scheme = useColorScheme() === 'light' ? 'light' : 'dark';
  const palette = colors(scheme);
  const { fontScale, height } = useWindowDimensions();
  const [viewport, setViewport] = useState(0);
  const [focused, setFocused] = useState(false);
  const [selection, setSelection] = useState({ start: value.length, end: value.length });
  const [selectionOverride, setSelectionOverride] = useState<{ start: number; end: number }>();
  const input = useRef<TextInputInstance>(null);
  const errorRange = useMemo(() => (error ? { start: offsetOf(value, error.line, error.col), end: Math.max(offsetOf(value, error.endLine, error.endCol), offsetOf(value, error.line, error.col) + 1) } : null), [value, error]);
  const segments = useMemo(() => highlight(value, errorRange), [value, errorRange]);
  const lines = useMemo(() => value.split('\n'), [value]);
  // Só a coluna do código rola na horizontal; a numeração fica fixa à esquerda (achado #20: ao
  // focar o campo com uma linha longa, o Android rolava a numeração para fora da tela).
  const codeViewport = Math.max(0, viewport - GUTTER);
  const editorWidth = useMemo(() => {
    const longest = lines.reduce((length, line) => Math.max(length, line.replace(/\t/g, '    ').length), 0);
    return Math.max(codeViewport, 22 + Math.ceil(longest * FONT * 0.65 * fontScale));
  }, [fontScale, lines, codeViewport]);
  const suggest = useMemo(() => completions(value, selection.start), [value, selection.start]);
  useEffect(() => {
    setSelection(current => current.end > value.length ? { start: value.length, end: value.length } : current);
  }, [value.length]);

  const insert = (name: string) => {
    const at = selection.start;
    const start = at - suggest.prefix.length;
    const addition = suggest.method ? `${name}()` : `${name}("")`;
    const next = value.slice(0, start) + addition + value.slice(selection.end);
    const caret = start + addition.length - (suggest.method ? 1 : 2);
    onChange(next);
    setSelection({ start: caret, end: caret });
    setSelectionOverride({ start: caret, end: caret });
    input.current?.focus();
  };

  const onKeyPress = (e: TextInputKeyPressEvent) => {
    const ev = e.nativeEvent as { key: string; metaKey?: boolean; ctrlKey?: boolean };
    if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) onEvaluate();
  };

  const isActive = (start: number) => activeRanges?.some(r => start >= r.start && start < r.end) ?? false;

  return (
    <View style={[styles.root, { backgroundColor: scheme === 'dark' ? '#111720' : '#FAFAFD', borderColor: focused ? theme.accent : theme.border }]}>
      <ScrollView style={styles.flex} keyboardShouldPersistTaps="handled" nestedScrollEnabled
        onLayout={event => setViewport(event.nativeEvent.layout.width)}>
        <View style={styles.row}>
          <Text accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
            style={[styles.gutter, { color: theme.muted, borderColor: theme.border }]}>
            {lines.map((_, index) => (
              <Text key={index} style={error?.line === index + 1 ? { color: theme.danger, fontWeight: '700' } : undefined}>
                {index > 0 ? '\n' : ''}{error?.line === index + 1 ? `›${index + 1}` : String(index + 1)}
              </Text>
            ))}
          </Text>
          <ScrollView horizontal nestedScrollEnabled keyboardShouldPersistTaps="handled" style={styles.flex} showsHorizontalScrollIndicator={editorWidth > codeViewport + 1}>
            <View style={{ width: editorWidth }}>
              <Text accessible={false} accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
                style={[styles.code, styles.layer]} pointerEvents="none">
                {segments.map((s, i) => (
                  <Text key={i} style={[{ color: palette[s.kind] },
                    s.error && { textDecorationLine: 'underline', textDecorationColor: theme.danger, textDecorationStyle: 'solid', backgroundColor: scheme === 'dark' ? 'rgba(255,120,120,0.18)' : 'rgba(200,40,40,0.12)' },
                    s.kind === 'mini' && isActive(s.start) && { backgroundColor: scheme === 'dark' ? 'rgba(143,227,176,0.25)' : 'rgba(22,115,63,0.15)' }]}>
                    {s.text}
                  </Text>
                ))}
                {'\n'}
              </Text>
              <TextInput
                ref={input}
                value={value}
                onChangeText={onChange}
                selection={selectionOverride}
                onSelectionChange={e => {
                  const next = e.nativeEvent.selection;
                  setSelection(next);
                  if (next.start === selectionOverride?.start && next.end === selectionOverride.end) setSelectionOverride(undefined);
                }}
                onKeyPress={onKeyPress}
                onFocus={() => setFocused(true)}
                onBlur={() => { setFocused(false); setSelectionOverride(undefined); }}
                multiline
                disableFullscreenUI
                scrollEnabled={false}
                autoCapitalize="none"
                autoCorrect={false}
                spellCheck={false}
                autoComplete="off"
                keyboardType={Platform.OS === 'ios' ? 'ascii-capable' : 'visible-password'}
                smartInsertDelete={false}
                accessibilityLabel="Editor de código do padrão"
                selectionColor={theme.accent}
                cursorColor={theme.accent}
                style={[styles.code, styles.input]}
              />
            </View>
          </ScrollView>
        </View>
      </ScrollView>
      {error ? (
        <View accessibilityLiveRegion="polite" style={[styles.errorBar, { backgroundColor: scheme === 'dark' ? '#302028' : '#FAECEE' }]}>
          <Text style={[styles.errorLocation, { color: theme.danger }]}>Linha {error.line} · Coluna {error.col}</Text>
          <Text selectable style={[styles.errorMessage, { color: theme.ink }]} numberOfLines={3}>{error.message}</Text>
        </View>
      ) : null}
      {focused && height > 286 && suggest.items.length > 0 ? <ScrollView horizontal keyboardShouldPersistTaps="always" showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips} style={[styles.chipBar, { borderTopColor: theme.border }]}>
        {suggest.items.map(item => (
          <Pressable key={item} accessibilityRole="button" accessibilityLabel={`Inserir ${item}`} onPress={() => insert(item)}
            style={({ pressed }) => [styles.chip, { backgroundColor: theme.elevated, opacity: pressed ? 0.6 : 1 }]}>
            <Text style={{ color: suggest.method ? palette.method : palette.function, fontFamily: MONO, fontSize: 13, fontWeight: '700' }}>{suggest.method ? `.${item}` : item}</Text>
          </Pressable>
        ))}
      </ScrollView> : null}
    </View>
  );
});

const styles = StyleSheet.create({
  root: { flex: 1, borderRadius: 10, borderCurve: 'continuous', borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  flex: { flex: 1, minWidth: 0 },
  row: { flexDirection: 'row', paddingVertical: 10 },
  gutter: { width: GUTTER, textAlign: 'right', paddingRight: 8, borderRightWidth: StyleSheet.hairlineWidth,
    fontFamily: MONO, fontSize: FONT, lineHeight: LINE, includeFontPadding: false },
  code: { fontFamily: MONO, fontSize: FONT, lineHeight: LINE, paddingHorizontal: 9, paddingVertical: 0, margin: 0, includeFontPadding: false },
  layer: { position: 'absolute', left: 0, right: 0, top: 0 },
  input: { color: 'transparent', minHeight: 164, textAlignVertical: 'top' },
  errorBar: { paddingHorizontal: 12, paddingVertical: 8, gap: 2 },
  errorLocation: { fontSize: 12, fontWeight: '700', fontVariant: ['tabular-nums'] },
  errorMessage: { fontSize: 13, lineHeight: 18 },
  chipBar: { flexGrow: 0, borderTopWidth: StyleSheet.hairlineWidth },
  chips: { gap: 6, padding: 6 },
  chip: { minHeight: 44, minWidth: 44, paddingHorizontal: 10, borderRadius: 7, justifyContent: 'center' },
});
