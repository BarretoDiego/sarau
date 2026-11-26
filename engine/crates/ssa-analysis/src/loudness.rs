//! Loudness (ITU-R BS.1770-4 / EBU R128) and true peak.

use std::f64::consts::PI;

use ssa_dsp::AudioBuffer;

/// Value returned by [`true_peak_dbtp`] for digital silence (keeps results finite,
/// so they serialise to JSON).
pub const TRUE_PEAK_FLOOR_DBTP: f32 = -144.0;

/// Biquad in f64 for the K-weighting (the gating sums need the extra precision).
#[derive(Clone, Copy)]
struct Biquad64 {
    b: [f64; 3],
    a: [f64; 2],
    z: [f64; 2],
}

impl Biquad64 {
    fn process(&mut self, x: f64) -> f64 {
        let y = self.b[0] * x + self.z[0];
        self.z[0] = self.b[1] * x - self.a[0] * y + self.z[1];
        self.z[1] = self.b[2] * x - self.a[1] * y;
        y
    }
}

/// K-weighting filters (pre-filter shelf + RLB high-pass) for any sample rate.
///
/// Analog prototypes as published for BS.1770 (the 48 kHz coefficients of the
/// recommendation are reproduced to ~1e-8), bilinear-transformed at `fs`.
fn k_weighting(fs: f64) -> (Biquad64, Biquad64) {
    // Stage 1: high shelf, +4 dB above ~1.7 kHz.
    let f0 = 1_681.974_450_955_533;
    let g = 3.999_843_853_973_347;
    let q = 0.707_175_236_955_419_6;
    let k = (PI * f0 / fs).tan();
    let vh = 10f64.powf(g / 20.0);
    let vb = vh.powf(0.499_666_774_154_541_6);
    let a0 = 1.0 + k / q + k * k;
    let shelf = Biquad64 {
        b: [
            (vh + vb * k / q + k * k) / a0,
            2.0 * (k * k - vh) / a0,
            (vh - vb * k / q + k * k) / a0,
        ],
        a: [2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0],
        z: [0.0; 2],
    };
    // Stage 2: RLB high-pass at ~38 Hz.
    let f0 = 38.135_470_876_024_44;
    let q = 0.500_327_037_323_877_3;
    let k = (PI * f0 / fs).tan();
    let a0 = 1.0 + k / q + k * k;
    let hp = Biquad64 {
        b: [1.0, -2.0, 1.0],
        a: [2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0],
        z: [0.0; 2],
    };
    (shelf, hp)
}

/// Integrated loudness in LUFS (ITU-R BS.1770-4: K-weighting, 400 ms blocks with
/// 75 % overlap, absolute gate at -70 LUFS, relative gate at -10 LU).
///
/// Works at any sample rate. Returns `None` for material shorter than one block or
/// when every block is below the absolute gate (e.g. silence).
#[must_use]
pub fn integrated_loudness(buffer: &AudioBuffer) -> Option<f64> {
    if buffer.sample_rate == 0 {
        return None;
    }
    let fs = f64::from(buffer.sample_rate);
    let step = (0.1 * fs).round() as usize;
    let len = buffer.left.len().min(buffer.right.len());
    if step == 0 || len < 4 * step {
        return None;
    }
    // Sum of squared K-weighted samples per 100 ms segment, both channels (G = 1).
    let segments = len / step;
    let mut seg = vec![0f64; segments];
    for ch in [&buffer.left, &buffer.right] {
        let (mut s1, mut s2) = k_weighting(fs);
        for (i, chunk) in ch[..segments * step].chunks_exact(step).enumerate() {
            let mut acc = 0.0;
            for &x in chunk {
                let y = s2.process(s1.process(f64::from(x)));
                acc += y * y;
            }
            seg[i] += acc;
        }
    }
    let block_len = (4 * step) as f64;
    let blocks: Vec<f64> = seg
        .windows(4)
        .map(|w| w.iter().sum::<f64>() / block_len)
        .collect();
    let lufs = |z: f64| -0.691 + 10.0 * z.log10();
    let above_abs: Vec<f64> = blocks
        .into_iter()
        .filter(|&z| z > 0.0 && lufs(z) > -70.0)
        .collect();
    if above_abs.is_empty() {
        return None;
    }
    let rel_gate = lufs(above_abs.iter().sum::<f64>() / above_abs.len() as f64) - 10.0;
    let gated: Vec<f64> = above_abs
        .into_iter()
        .filter(|&z| lufs(z) > rel_gate)
        .collect();
    if gated.is_empty() {
        return None;
    }
    Some(lufs(gated.iter().sum::<f64>() / gated.len() as f64))
}

const TP_PHASES: usize = 4;
const TP_TAPS_PER_PHASE: usize = 16;

/// Polyphase 4x interpolator (windowed sinc, Blackman), phases reversed for dot products.
fn true_peak_phases() -> [[f32; TP_TAPS_PER_PHASE]; TP_PHASES] {
    let n = TP_PHASES * TP_TAPS_PER_PHASE;
    let centre = (n - 1) as f64 / 2.0;
    let mut h = vec![0f64; n];
    for (i, v) in h.iter_mut().enumerate() {
        let t = (i as f64 - centre) / TP_PHASES as f64;
        let sinc = if t.abs() < 1e-12 {
            1.0
        } else {
            (PI * t).sin() / (PI * t)
        };
        let x = 2.0 * PI * i as f64 / (n - 1) as f64;
        let w = 0.42 - 0.5 * x.cos() + 0.08 * (2.0 * x).cos();
        *v = sinc * w;
    }
    let mut phases = [[0f32; TP_TAPS_PER_PHASE]; TP_PHASES];
    for (p, phase) in phases.iter_mut().enumerate() {
        let sum: f64 = (0..TP_TAPS_PER_PHASE).map(|j| h[j * TP_PHASES + p]).sum();
        for (j, c) in phase.iter_mut().enumerate() {
            // Reversed so output = dot(phase, x[m..m + taps]); unity DC gain per phase.
            *c = (h[(TP_TAPS_PER_PHASE - 1 - j) * TP_PHASES + p] / sum) as f32;
        }
    }
    phases
}

/// True peak in dBTP: 4x oversampled (polyphase windowed-sinc interpolator) maximum
/// of |x| over both channels, as in ITU-R BS.1770-4 Annex 2.
///
/// Inter-sample values are only evaluated near samples within 12 dB of the sample
/// peak (where an over can occur in practice). Silence returns
/// [`TRUE_PEAK_FLOOR_DBTP`].
#[must_use]
pub fn true_peak_dbtp(buffer: &AudioBuffer) -> f32 {
    let phases = true_peak_phases();
    let mut peak = 0f32;
    for ch in [&buffer.left, &buffer.right] {
        peak = peak.max(channel_true_peak(ch, &phases));
    }
    if peak <= 0.0 {
        TRUE_PEAK_FLOOR_DBTP
    } else {
        (20.0 * peak.log10()).max(TRUE_PEAK_FLOOR_DBTP)
    }
}

fn channel_true_peak(x: &[f32], phases: &[[f32; TP_TAPS_PER_PHASE]; TP_PHASES]) -> f32 {
    let sample_peak = x.iter().fold(0f32, |m, v| m.max(v.abs()));
    if sample_peak <= 0.0 {
        return 0.0;
    }
    let gate = sample_peak * 0.25;
    let pad = TP_TAPS_PER_PHASE - 1;
    let mut padded = vec![0f32; x.len() + 2 * pad];
    padded[pad..pad + x.len()].copy_from_slice(x);
    let mut peak = sample_peak;
    for m in 0..x.len() + pad {
        let window = &padded[m..m + TP_TAPS_PER_PHASE];
        // Centre of the window is around index taps/2 of `window`.
        let c = TP_TAPS_PER_PHASE / 2;
        if window[c - 2..=c + 1].iter().all(|v| v.abs() < gate) {
            continue;
        }
        for phase in phases {
            let y: f32 = phase.iter().zip(window).map(|(h, v)| h * v).sum();
            peak = peak.max(y.abs());
        }
    }
    peak
}

#[cfg(test)]
mod tests {
    #![expect(clippy::expect_used, reason = "tests")]

    use super::*;

    fn sine(sr: u32, freq: f64, peak_db: f64, secs: f64, phase: f64) -> Vec<f32> {
        let a = 10f64.powf(peak_db / 20.0);
        (0..(secs * f64::from(sr)) as usize)
            .map(|n| (a * (2.0 * PI * freq * n as f64 / f64::from(sr) + phase).sin()) as f32)
            .collect()
    }

    fn stereo_sine_lufs(sr: u32) -> f64 {
        let x = sine(sr, 1_000.0, -23.0, 20.0, 0.0);
        integrated_loudness(&AudioBuffer::from_mono(sr, x)).expect("loudness")
    }

    #[test]
    fn ebu_reference_sine_is_minus_23_lufs_at_48k() {
        let l = stereo_sine_lufs(48_000);
        assert!((l + 23.0).abs() <= 0.1, "{l}");
    }

    #[test]
    fn ebu_reference_sine_is_minus_23_lufs_at_44k1() {
        let l = stereo_sine_lufs(44_100);
        assert!((l + 23.0).abs() <= 0.1, "{l}");
    }

    #[test]
    fn ebu_reference_sine_is_minus_23_lufs_at_96k() {
        let l = stereo_sine_lufs(96_000);
        assert!((l + 23.0).abs() <= 0.1, "{l}");
    }

    #[test]
    fn k_weighting_matches_bs1770_coefficients_at_48k() {
        let (s, h) = k_weighting(48_000.0);
        assert!((s.b[0] - 1.535_124_859_586_97).abs() < 1e-8);
        assert!((s.a[0] + 1.690_659_293_182_41).abs() < 1e-8);
        assert!((h.a[0] + 1.990_047_454_833_98).abs() < 1e-8);
    }

    #[test]
    fn relative_gate_ignores_quiet_passages() {
        // 10 s at -23 LUFS then 10 s at -60: the quiet part is gated out.
        let mut x = sine(48_000, 1_000.0, -23.0, 10.0, 0.0);
        x.extend(sine(48_000, 1_000.0, -60.0, 10.0, 0.0));
        let l = integrated_loudness(&AudioBuffer::from_mono(48_000, x)).expect("loudness");
        assert!((l + 23.0).abs() <= 0.1, "{l}");
    }

    #[test]
    fn silence_has_no_loudness() {
        assert_eq!(
            integrated_loudness(&AudioBuffer::from_mono(48_000, vec![0.0; 96_000])),
            None
        );
    }

    #[test]
    fn too_short_has_no_loudness() {
        assert_eq!(
            integrated_loudness(&AudioBuffer::from_mono(48_000, vec![0.1; 1000])),
            None
        );
    }

    #[test]
    fn true_peak_finds_inter_sample_over() {
        // fs/4 sine at 45 degrees: samples sit at 0.707 A, the true peak is A.
        let x = sine(48_000, 12_000.0, -6.0, 0.5, PI / 4.0);
        let sample_peak = 20.0 * x.iter().fold(0f32, |m, v| m.max(v.abs())).log10();
        let tp = true_peak_dbtp(&AudioBuffer::from_mono(48_000, x));
        assert!((sample_peak + 9.03).abs() < 0.05, "{sample_peak}");
        assert!((tp + 6.0).abs() < 0.3, "{tp}");
    }

    #[test]
    fn true_peak_of_low_sine_equals_sample_peak() {
        let x = sine(44_100, 997.0, -1.0, 1.0, 0.3);
        let tp = true_peak_dbtp(&AudioBuffer::from_mono(44_100, x));
        assert!((tp + 1.0).abs() < 0.05, "{tp}");
    }

    #[test]
    fn true_peak_of_silence_is_floor() {
        assert_eq!(
            true_peak_dbtp(&AudioBuffer::from_mono(48_000, vec![0.0; 100])),
            TRUE_PEAK_FLOOR_DBTP
        );
    }
}
