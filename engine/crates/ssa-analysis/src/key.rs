//! Musical key estimation: tuning-robust chroma + Krumhansl–Kessler profiles.

use ssa_dsp::{Biquad, BiquadCoefs};

use crate::stft::Stft;

/// Major or minor mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub enum KeyMode {
    /// Major (Ionian).
    Major,
    /// Minor (Aeolian / harmonic minor).
    Minor,
}

/// Estimated key of a track.
#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct KeyEstimate {
    /// Tonic pitch class: 0 = C, 1 = C♯/D♭, …, 11 = B.
    pub tonic: u8,
    /// Mode.
    pub mode: KeyMode,
    /// Confidence in `0..=1` (low when the relative major/minor is almost as likely).
    pub confidence: f32,
}

const MAJOR_NAMES: [&str; 12] = [
    "C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B",
];
const MINOR_NAMES: [&str; 12] = [
    "Cm", "C#m", "Dm", "Ebm", "Em", "Fm", "F#m", "Gm", "G#m", "Am", "Bbm", "Bm",
];

impl KeyEstimate {
    /// Camelot wheel number (1–12).
    #[must_use]
    pub fn camelot_number(&self) -> u8 {
        let major_tonic = match self.mode {
            KeyMode::Major => self.tonic % 12,
            KeyMode::Minor => (self.tonic % 12 + 3) % 12,
        };
        ((major_tonic * 7) % 12 + 7) % 12 + 1
    }

    /// Camelot code, e.g. `"8B"` for C major and `"8A"` for A minor.
    #[must_use]
    pub fn camelot(&self) -> String {
        let letter = match self.mode {
            KeyMode::Major => 'B',
            KeyMode::Minor => 'A',
        };
        format!("{}{letter}", self.camelot_number())
    }

    /// Conventional name: `"C"`, `"Eb"`, `"Am"`, `"F#m"`.
    #[must_use]
    pub fn name(&self) -> String {
        let i = usize::from(self.tonic % 12);
        match self.mode {
            KeyMode::Major => MAJOR_NAMES[i],
            KeyMode::Minor => MINOR_NAMES[i],
        }
        .to_owned()
    }

    /// Harmonic-mixing compatibility: same key, relative major/minor, or ±1 on the
    /// Camelot wheel in the same mode.
    #[must_use]
    pub fn is_compatible(&self, other: &KeyEstimate) -> bool {
        let (a, b) = (self.camelot_number(), other.camelot_number());
        if a == b {
            return true;
        }
        let diff = (i16::from(a) - i16::from(b)).rem_euclid(12);
        self.mode == other.mode && (diff == 1 || diff == 11)
    }
}

/// Krumhansl–Kessler probe-tone profiles (C major / C minor).
const KK_MAJOR: [f64; 12] = [
    6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88,
];
const KK_MINOR: [f64; 12] = [
    6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17,
];

/// Estimates the key of `mono`.
///
/// Algorithm: decimate to ~11–12 kHz, STFT (≈2.9 Hz bins), spectral peaks between
/// 55 Hz and 2 kHz with parabolic frequency interpolation, global tuning offset
/// (magnitude-weighted circular mean of the peaks' cent deviations), per-frame chroma
/// normalised and averaged over non-silent frames, then Pearson correlation with the
/// 24 rotated Krumhansl–Kessler profiles. Returns `None` for silence or unpitched audio.
#[must_use]
pub fn detect_key(mono: &[f32], sample_rate: u32) -> Option<KeyEstimate> {
    let chroma = chroma_profile(mono, sample_rate)?;
    let mut scores: Vec<(f64, u8, KeyMode)> = Vec::with_capacity(24);
    for tonic in 0..12u8 {
        for (profile, mode) in [(&KK_MAJOR, KeyMode::Major), (&KK_MINOR, KeyMode::Minor)] {
            let rotated: [f64; 12] =
                std::array::from_fn(|pc| profile[(pc + 12 - usize::from(tonic)) % 12]);
            scores.push((pearson(&chroma, &rotated), tonic, mode));
        }
    }
    scores.sort_by(|a, b| b.0.total_cmp(&a.0));
    let (best, tonic, mode) = scores[0];
    let second = scores[1].0;
    let confidence =
        (best.clamp(0.0, 1.0) * ((best - second) * 10.0).clamp(0.0, 1.0)).sqrt() as f32;
    Some(KeyEstimate {
        tonic,
        mode,
        confidence,
    })
}

/// Average chroma (C..B) of the material, or `None` if nothing pitched is found.
fn chroma_profile(mono: &[f32], sample_rate: u32) -> Option<[f64; 12]> {
    if sample_rate < 8_000 || mono.len() < 4096 {
        return None;
    }
    let decim = (sample_rate / 11_025).max(1) as usize;
    let sr = f64::from(sample_rate) / decim as f64;
    let x = decimate(mono, sample_rate, decim);
    let size = if sr <= 16_000.0 { 4096 } else { 8192 };
    let mut stft = Stft::new(size, size / 2);
    let bins = size / 2 + 1;
    let bin_hz = sr / size as f64;
    let k_lo = ((55.0 / bin_hz).floor() as usize).max(2);
    let k_hi = ((2_000.0 / bin_hz).ceil() as usize).min(bins - 2);
    if k_lo >= k_hi {
        return None;
    }

    // Pass 1: spectral peaks per frame (pitch in MIDI units, magnitude).
    let frames = stft.frame_count(x.len());
    let mut peaks: Vec<(f32, f32)> = Vec::new();
    let mut frame_ranges: Vec<(usize, usize, f32)> = Vec::with_capacity(frames);
    for i in 0..frames {
        let m = stft.magnitudes(&x, i);
        let band = &m[k_lo - 1..=k_hi + 1];
        let frame_max = band.iter().copied().fold(0f32, f32::max);
        let energy: f32 = band.iter().map(|v| v * v).sum();
        let start = peaks.len();
        if frame_max > 1e-6 {
            let thr = frame_max * 0.01;
            for k in k_lo..=k_hi {
                let (a, b, c) = (m[k - 1], m[k], m[k + 1]);
                if b > a && b >= c && b > thr {
                    let (la, lb, lc) = (a.max(1e-12).ln(), b.ln(), c.max(1e-12).ln());
                    let den = la - 2.0 * lb + lc;
                    let delta = if den.abs() > 1e-12 {
                        (0.5 * (la - lc) / den).clamp(-0.5, 0.5)
                    } else {
                        0.0
                    };
                    let f = (k as f64 + f64::from(delta)) * bin_hz;
                    let pitch = 69.0 + 12.0 * (f / 440.0).log2();
                    peaks.push((pitch as f32, b));
                }
            }
        }
        frame_ranges.push((start, peaks.len(), energy));
    }
    if peaks.is_empty() {
        return None;
    }

    // Global tuning: circular mean of the fractional semitone deviations.
    let (mut re, mut im) = (0f64, 0f64);
    for &(p, a) in &peaks {
        let ang = 2.0 * std::f64::consts::PI * f64::from(p);
        re += f64::from(a) * ang.cos();
        im += f64::from(a) * ang.sin();
    }
    let tuning = im.atan2(re) / (2.0 * std::f64::consts::PI);

    // Pass 2: per-frame chroma, normalised, averaged over non-silent frames.
    let max_energy = frame_ranges.iter().map(|r| r.2).fold(0f32, f32::max);
    let mut chroma = [0f64; 12];
    let mut used = 0usize;
    for &(s, e, energy) in &frame_ranges {
        if s == e || energy < max_energy * 1e-5 {
            continue;
        }
        let mut fc = [0f64; 12];
        for &(p, a) in &peaks[s..e] {
            let pc = ((f64::from(p) - tuning).round() as i64).rem_euclid(12) as usize;
            fc[pc] += f64::from(a);
        }
        let m = fc.iter().copied().fold(0f64, f64::max);
        if m > 0.0 {
            for (c, v) in chroma.iter_mut().zip(fc) {
                *c += v / m;
            }
            used += 1;
        }
    }
    (used > 0).then_some(chroma)
}

/// Low-pass (4th order, ≤ 3 kHz) and keep every `factor`-th sample.
fn decimate(x: &[f32], sample_rate: u32, factor: usize) -> Vec<f32> {
    if factor <= 1 {
        return x.to_vec();
    }
    let sr = f64::from(sample_rate);
    let cutoff = (0.3 * sr / factor as f64).min(3_000.0);
    let coefs = BiquadCoefs::lowpass(sr, cutoff, std::f64::consts::FRAC_1_SQRT_2);
    let (mut f1, mut f2) = (Biquad::new(coefs), Biquad::new(coefs));
    let mut out = Vec::with_capacity(x.len() / factor + 1);
    for (i, &v) in x.iter().enumerate() {
        let y = f2.process(f1.process(v));
        if i % factor == 0 {
            out.push(y);
        }
    }
    out
}

fn pearson(a: &[f64; 12], b: &[f64; 12]) -> f64 {
    let ma = a.iter().sum::<f64>() / 12.0;
    let mb = b.iter().sum::<f64>() / 12.0;
    let (mut num, mut da, mut db) = (0.0, 0.0, 0.0);
    for (x, y) in a.iter().zip(b) {
        num += (x - ma) * (y - mb);
        da += (x - ma) * (x - ma);
        db += (y - mb) * (y - mb);
    }
    if da <= 0.0 || db <= 0.0 {
        0.0
    } else {
        num / (da * db).sqrt()
    }
}

#[cfg(test)]
mod tests {
    #![expect(clippy::expect_used, reason = "tests")]

    use super::*;
    use crate::testsignals::progression;

    fn key(tonic: u8, mode: KeyMode) -> KeyEstimate {
        KeyEstimate {
            tonic,
            mode,
            confidence: 1.0,
        }
    }

    #[test]
    fn camelot_and_name_table() {
        use KeyMode::{Major, Minor};
        let table = [
            (0, Major, "8B", "C"),
            (7, Major, "9B", "G"),
            (2, Major, "10B", "D"),
            (9, Major, "11B", "A"),
            (4, Major, "12B", "E"),
            (11, Major, "1B", "B"),
            (6, Major, "2B", "F#"),
            (1, Major, "3B", "Db"),
            (8, Major, "4B", "Ab"),
            (3, Major, "5B", "Eb"),
            (10, Major, "6B", "Bb"),
            (5, Major, "7B", "F"),
            (9, Minor, "8A", "Am"),
            (4, Minor, "9A", "Em"),
            (11, Minor, "10A", "Bm"),
            (6, Minor, "11A", "F#m"),
            (1, Minor, "12A", "C#m"),
            (8, Minor, "1A", "G#m"),
            (3, Minor, "2A", "Ebm"),
            (10, Minor, "3A", "Bbm"),
            (5, Minor, "4A", "Fm"),
            (0, Minor, "5A", "Cm"),
            (7, Minor, "6A", "Gm"),
            (2, Minor, "7A", "Dm"),
        ];
        for (tonic, mode, cam, name) in table {
            let k = key(tonic, mode);
            assert_eq!((k.camelot().as_str(), k.name().as_str()), (cam, name));
        }
    }

    #[test]
    fn compatibility_rules() {
        use KeyMode::{Major, Minor};
        let c = key(0, Major);
        assert!(c.is_compatible(&key(0, Major)));
        assert!(c.is_compatible(&key(9, Minor))); // relative Am
        assert!(c.is_compatible(&key(7, Major))); // 9B
        assert!(c.is_compatible(&key(5, Major))); // 7B
        assert!(!c.is_compatible(&key(2, Major))); // 10B
        assert!(!c.is_compatible(&key(4, Minor))); // 9A: diagonal move not allowed
        assert!(key(11, Major).is_compatible(&key(4, Major))); // 1B <-> 12B wraps
    }

    const C_MAJOR: [&[u8]; 4] = [
        &[48, 60, 64, 67],
        &[41, 65, 69, 72],
        &[43, 67, 71, 74],
        &[48, 60, 64, 67],
    ];
    const A_MINOR: [&[u8]; 4] = [
        &[45, 57, 60, 64],
        &[38, 62, 65, 69],
        &[40, 56, 59, 64],
        &[45, 57, 60, 64],
    ];

    #[test]
    fn c_major_progression_is_c_major() {
        let x = progression(44_100, &C_MAJOR, 2.0, 3, 440.0);
        let k = detect_key(&x, 44_100).expect("key");
        assert_eq!((k.tonic, k.mode), (0, KeyMode::Major), "{k:?}");
    }

    #[test]
    fn c_major_progression_detuned_at_48k() {
        // A4 = 446 Hz (+23.5 cents): the tuning estimate must absorb it.
        let x = progression(48_000, &C_MAJOR, 2.0, 3, 446.0);
        let k = detect_key(&x, 48_000).expect("key");
        assert_eq!((k.tonic, k.mode), (0, KeyMode::Major), "{k:?}");
    }

    #[test]
    fn a_minor_progression_is_a_minor() {
        let x = progression(44_100, &A_MINOR, 2.0, 3, 440.0);
        let k = detect_key(&x, 44_100).expect("key");
        assert_eq!(k.name(), "Am", "{k:?}");
    }

    #[test]
    fn transposed_progression_is_compatible_with_its_key() {
        // I-IV-V-I in E major (+4 semitones).
        let chords: Vec<Vec<u8>> = C_MAJOR
            .iter()
            .map(|c| c.iter().map(|n| n + 4).collect())
            .collect();
        let refs: Vec<&[u8]> = chords.iter().map(Vec::as_slice).collect();
        let x = progression(48_000, &refs, 2.0, 3, 440.0);
        let k = detect_key(&x, 48_000).expect("key");
        assert!(k.is_compatible(&key(4, KeyMode::Major)), "{k:?}");
    }

    #[test]
    fn silence_has_no_key() {
        assert!(detect_key(&vec![0.0; 48_000], 48_000).is_none());
    }
}
