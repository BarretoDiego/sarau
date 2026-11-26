//! Transient detection (pad chopping) and the fine time-domain onset function used to
//! place beats and onsets with ~1.5 ms precision.

use crate::stft::{analysis_fft_size, spectral_flux};

/// Block-energy rise function: `rise[b] = max(0, ln E[b] - ln max(E[b-L..b]))`, L ≈ 12 ms.
///
/// Spectral flux is computed on ~20 ms windows, so it locates a transient only to
/// within half a window. This function works on ~1.5 ms blocks and is used to snap
/// coarse positions to the actual attack.
pub(crate) struct FineOnset {
    /// Samples per block.
    pub block: usize,
    /// Energy rise per block (natural log units; 0.69 = +3 dB).
    pub rise: Vec<f32>,
}

impl FineOnset {
    pub(crate) fn compute(mono: &[f32], sample_rate: u32) -> Self {
        let block = (sample_rate as usize / 700).clamp(16, 256);
        let energies: Vec<f32> = mono
            .chunks(block)
            .map(|c| c.iter().map(|x| x * x).sum::<f32>())
            .collect();
        let mean =
            energies.iter().map(|&e| f64::from(e)).sum::<f64>() / energies.len().max(1) as f64;
        // Floor at -40 dB below the mean block energy: rises out of near-silence stay
        // bounded and dither/noise does not produce huge ratios.
        let eps = (mean * 1e-4).max(1e-12) as f32;
        // Compare each block with the loudest of the previous ~12 ms, so the ripple of
        // low-frequency tones (a 50 Hz kick tail) does not look like an attack.
        let lookback = ((0.012 * f64::from(sample_rate)) as usize)
            .div_ceil(block)
            .max(1);
        let logs: Vec<f32> = energies.iter().map(|e| (e + eps).ln()).collect();
        let floor = eps.ln();
        let rise = (0..logs.len())
            .map(|b| {
                let prev = logs[b.saturating_sub(lookback)..b]
                    .iter()
                    .copied()
                    .fold(floor, f32::max);
                (logs[b] - prev).max(0.0)
            })
            .collect();
        Self { block, rise }
    }

    /// Strongest rise in `[from, to)` (sample indices): `(sample_of_block_start, rise)`.
    pub(crate) fn strongest_in(&self, from: usize, to: usize) -> Option<(usize, f32)> {
        let b0 = from / self.block;
        let b1 = to.div_ceil(self.block).min(self.rise.len());
        let mut best: Option<(usize, f32)> = None;
        for (b, &r) in self.rise.iter().enumerate().take(b1).skip(b0) {
            if best.is_none_or(|(_, br)| r > br) {
                best = Some((b * self.block, r));
            }
        }
        best
    }
}

/// Detects transients (drum hits, note attacks) for pad chopping.
///
/// Returns the **sample frame index** of each transient, ascending. `sensitivity` in
/// `0..=1` lowers the detection threshold as it grows (0.5 is a good default).
///
/// Algorithm: log-magnitude spectral flux (Hann, ~23 ms window, ~6 ms hop), normalised
/// to its maximum, peak picking with an adaptive (local mean + delta) threshold and a
/// 30 ms minimum gap, then each peak is snapped to the strongest ~1.5 ms block-energy
/// rise inside its analysis window.
#[must_use]
pub fn detect_onsets(mono: &[f32], sample_rate: u32, sensitivity: f32) -> Vec<usize> {
    if sample_rate == 0 || mono.len() < 64 {
        return Vec::new();
    }
    let sensitivity = if sensitivity.is_finite() {
        sensitivity.clamp(0.0, 1.0)
    } else {
        0.5
    };
    let size = analysis_fft_size(sample_rate);
    let hop = size / 4;
    let sf = spectral_flux(mono, sample_rate, size, hop);
    let max = sf.flux.iter().copied().fold(0f32, f32::max);
    if max <= 0.0 {
        return Vec::new();
    }
    let env: Vec<f32> = sf.flux.iter().map(|f| f / max).collect();
    let fr = sf.frame_rate;
    // Threshold above the local mean, relative to the strongest hit: 0.31 at
    // sensitivity 0, 0.085 at 0.5, 0.01 at 1.
    let delta = 0.01 + 0.3 * (1.0 - sensitivity) * (1.0 - sensitivity);
    let min_gap_frames = ((0.030 * fr).round() as usize).max(1);
    let min_gap_samples = (0.030 * f64::from(sample_rate)) as usize;
    let pre_max = 3usize;
    let post_max = 3usize;
    let pre_avg = ((0.1 * fr) as usize).max(1);
    let post_avg = 3usize;

    let fine = FineOnset::compute(mono, sample_rate);
    let mut onsets: Vec<usize> = Vec::new();
    let mut last_frame: Option<usize> = None;
    for n in 0..env.len() {
        let v = env[n];
        if v < delta {
            continue;
        }
        let lo = n.saturating_sub(pre_max);
        let hi = (n + post_max + 1).min(env.len());
        if env[lo..hi].iter().any(|&x| x > v) {
            continue;
        }
        let alo = n.saturating_sub(pre_avg);
        let ahi = (n + post_avg + 1).min(env.len());
        let mean = env[alo..ahi].iter().sum::<f32>() / (ahi - alo) as f32;
        if v < mean + delta {
            continue;
        }
        if last_frame.is_some_and(|l| n - l < min_gap_frames) {
            continue;
        }
        last_frame = Some(n);
        // Snap to the attack: the frame centred on n * hop sees the hit anywhere within
        // its window, so search the whole window for the sharpest energy rise.
        let centre = n * hop;
        let from = centre.saturating_sub(size / 2);
        let to = (centre + size / 2).min(mono.len());
        let pos = fine
            .strongest_in(from, to)
            .map_or(centre.min(mono.len() - 1), |(s, _)| s);
        if onsets
            .last()
            .is_none_or(|&prev| pos >= prev + min_gap_samples)
        {
            onsets.push(pos);
        }
    }
    onsets
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testsignals::{Rng, hat, kick, mix_at, snare};

    fn hit_track(sr: u32) -> (Vec<f32>, Vec<usize>) {
        let times = [
            0.10, 0.37, 0.52, 0.81, 1.05, 1.30, 1.62, 1.75, 2.10, 2.42, 2.60, 3.01, 3.33, 3.47,
            3.90,
        ];
        let mut rng = Rng::new(7);
        let k = kick(sr);
        let mut x = vec![0f32; (4.5 * f64::from(sr)) as usize];
        let mut truth = Vec::new();
        for (i, t) in times.iter().enumerate() {
            let s = (t * f64::from(sr)).round() as usize;
            truth.push(s);
            match i % 3 {
                0 => mix_at(&mut x, &k, s, 0.9),
                1 => mix_at(&mut x, &snare(sr, &mut rng), s, 0.6),
                _ => mix_at(&mut x, &hat(sr, &mut rng), s, 0.3),
            }
        }
        // Low background noise so nothing starts from digital silence.
        for v in &mut x {
            *v += rng.next_f32() * 0.001;
        }
        (x, truth)
    }

    fn check(sr: u32) {
        let (x, truth) = hit_track(sr);
        let found = detect_onsets(&x, sr, 0.5);
        assert_eq!(found.len(), truth.len(), "found {found:?}");
        let tol = (0.005 * f64::from(sr)) as i64;
        for (f, t) in found.iter().zip(&truth) {
            assert!(
                (*f as i64 - *t as i64).abs() <= tol,
                "onset {f} vs truth {t}"
            );
        }
    }

    #[test]
    fn finds_every_drum_hit_within_5ms_at_44k1() {
        check(44_100);
    }

    #[test]
    fn finds_every_drum_hit_within_5ms_at_48k() {
        check(48_000);
    }

    #[test]
    fn silence_has_no_onsets() {
        assert!(detect_onsets(&[0.0; 48_000], 48_000, 1.0).is_empty());
    }
}
