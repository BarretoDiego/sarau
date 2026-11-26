import { memo, type ReactNode } from 'react';
import { Image } from 'expo-image';
import { LinearGradient } from 'expo-linear-gradient';
import { StyleSheet, Text, View } from 'react-native';
import { alpha } from '../../vendor/vitrola/ambient';

const IVORY = require('../../../assets/instruments/keys/ivory.png');
const EBONY = require('../../../assets/instruments/keys/ebony.png');
const FASCIA = require('../../../assets/instruments/keys/fascia.png');
const WALNUT = require('../../../assets/instruments/keys/walnut-cheek.png');

const sidePadding = (compact: boolean) => compact ? 8 : 12;

export function keybedPlayableWidth(outerWidth: number, compact: boolean) {
  return Math.max(0, outerWidth - (sidePadding(compact) + StyleSheet.hairlineWidth) * 2);
}

export function KeybedCase({ children, compact }: { children: ReactNode; compact: boolean }) {
  const side = sidePadding(compact);
  return (
    <View style={[styles.case, { paddingHorizontal: side, paddingBottom: compact ? 6 : 9 }]}>
      <View pointerEvents="none" style={StyleSheet.absoluteFill}>
        <LinearGradient colors={['#192731', '#10161C', '#080D12']} style={StyleSheet.absoluteFill} />
        <Image source={WALNUT} contentFit="fill" style={[styles.cheek, { left: 0, width: side }]} />
        <Image source={WALNUT} contentFit="fill" style={[styles.cheek, { right: 0, width: side }]} />
      </View>
      <View pointerEvents="none" style={[styles.fascia, { height: compact ? 17 : 30 }]}>
        <Image source={FASCIA} contentFit="fill" style={StyleSheet.absoluteFill} />
      </View>
      {children}
      <View pointerEvents="none" style={styles.fallboardLip} />
    </View>
  );
}

export const KeycapArtwork = memo(function KeycapArtwork({ black, muted, lit, echo = false, tonic, note, accent }: {
  black: boolean;
  muted: boolean;
  lit: boolean;
  /** Nota do acorde segurado em outra tecla: luz suave, sem afundar a tecla. */
  echo?: boolean;
  tonic: boolean;
  note: string;
  accent: string;
}) {
  const active = lit && !muted;
  const textColor = black ? muted ? '#BFC2CD' : '#F3EEE3' : muted ? '#382E39' : '#2B211C';
  return (
    <View pointerEvents="none" style={styles.keyWell}>
      <View style={[
        styles.keycap,
        black ? styles.ebony : styles.ivory,
        active && { transform: [{ translateY: 2 }] },
      ]}>
        <Image source={black ? EBONY : IVORY} contentFit="fill" style={StyleSheet.absoluteFill} />
        {active ? (
          <View style={[styles.contactLight, { backgroundColor: alpha(accent, black ? 0.38 : 0.29) }]} />
        ) : echo && !muted ? (
          <View style={[styles.contactLight, { backgroundColor: alpha(accent, black ? 0.24 : 0.16) }]} />
        ) : null}
        {muted ? <View style={[styles.damper, black && styles.darkDamper]} /> : null}
        <View style={[styles.label, black && styles.ebonyLabel]}>
          {tonic && !muted ? <View style={[styles.registerDot, { backgroundColor: active ? accent : black ? '#EEC390' : '#744525' }]} /> : null}
          <Text
            accessible={false}
            maxFontSizeMultiplier={1.35}
            numberOfLines={1}
            adjustsFontSizeToFit
            minimumFontScale={0.7}
            style={[styles.note, black && styles.accidental, { color: textColor }]}
          >
            {note}
          </Text>
        </View>
        {active ? <View style={[styles.contactEdge, { backgroundColor: accent }]} /> : null}
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  case: {
    backgroundColor: '#11191E', borderColor: '#3B3030', borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12, borderCurve: 'continuous', overflow: 'hidden', paddingTop: 2,
  },
  cheek: { position: 'absolute', top: 2, bottom: 1 },
  fascia: { backgroundColor: '#17262D', marginHorizontal: -1 },
  fallboardLip: {
    position: 'absolute', bottom: 0, left: 7, right: 7, height: 3,
    backgroundColor: '#1E2A30', borderTopColor: '#4E5554', borderTopWidth: StyleSheet.hairlineWidth,
  },
  keyWell: { ...StyleSheet.absoluteFill, overflow: 'hidden' },
  keycap: { ...StyleSheet.absoluteFill, overflow: 'hidden' },
  ivory: {
    left: 1, right: 1, bottom: 1, backgroundColor: '#EAE1D2',
    borderBottomLeftRadius: 4, borderBottomRightRadius: 4,
  },
  ebony: {
    left: 0.5, right: 0.5, bottom: 2, backgroundColor: '#141820',
    borderBottomLeftRadius: 4, borderBottomRightRadius: 4,
  },
  contactLight: StyleSheet.absoluteFill,
  damper: { ...StyleSheet.absoluteFill, backgroundColor: '#847D9255' },
  darkDamper: { backgroundColor: '#2C303D82' },
  contactEdge: { position: 'absolute', height: 2, left: 4, right: 4, bottom: 3, borderRadius: 1 },
  label: {
    position: 'absolute', bottom: 12, left: 2, right: 2,
    justifyContent: 'flex-end', alignItems: 'center', gap: 4,
  },
  ebonyLabel: { bottom: 10 },
  note: { maxWidth: '100%', fontSize: 12, fontWeight: '800', textAlign: 'center' },
  accidental: { fontSize: 11 },
  registerDot: { width: 4, height: 4, borderRadius: 2 },
});
