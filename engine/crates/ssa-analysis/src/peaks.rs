//! Three-band waveform peaks for scrolling DJ waveforms.

use std::f64::consts::FRAC_1_SQRT_2;

use ssa_dsp::{AudioBuffer, Biquad, BiquadCoefs};

/// Crossover between the low and mid bands, in Hz.
pub const LOW_MID_CROSSOVER_HZ: f64 = 250.0;
/// Crossover between the mid and high bands, in Hz.
pub const MID_HIGH_CROSSOVER_HZ: f64 = 2_500.0;

/// Peak envelope per bin of `frames_per_bin` sample frames.
#[derive(Debug, Clone, PartialEq, Default)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct WaveformPeaks {
    /// Sample frames per bin.
    pub frames_per_bin: usize,
    /// Max |x| of the mono downmix per band: `[low < 250 Hz, mid, high > 2.5 kHz]`
    /// (4th-order Linkwitz–Riley splits).
    pub bins: Vec<[f32; 3]>,
    /// Max |x| over both channels, full band.
    pub overall: Vec<f32>,
}

/// Two cascaded 2nd-order Butterworth sections (Linkwitz–Riley 4th order).
struct Lr4([Biquad; 2]);

impl Lr4 {
    fn new(coefs: BiquadCoefs) -> Self {
        Self([Biquad::new(coefs), Biquad::new(coefs)])
    }

    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        let y = self.0[0].process(x);
        self.0[1].process(y)
    }
}

/// Computes three-band and full-band peaks of `buffer`, one bin per
/// `frames_per_bin` frames (0 is treated as 1). The last bin may be partial.
#[must_use]
pub fn waveform_peaks(buffer: &AudioBuffer, frames_per_bin: usize) -> WaveformPeaks {
    let fpb = frames_per_bin.max(1);
    let len = buffer.left.len().min(buffer.right.len());
    let n_bins = len.div_ceil(fpb);
    let mut bins = Vec::with_capacity(n_bins);
    let mut overall = Vec::with_capacity(n_bins);
    if buffer.sample_rate == 0 {
        return WaveformPeaks {
            frames_per_bin: fpb,
            bins,
            overall,
        };
    }
    let sr = f64::from(buffer.sample_rate);
    let q = FRAC_1_SQRT_2;
    let mut low = Lr4::new(BiquadCoefs::lowpass(sr, LOW_MID_CROSSOVER_HZ, q));
    let mut mid_hp = Lr4::new(BiquadCoefs::highpass(sr, LOW_MID_CROSSOVER_HZ, q));
    let mut mid_lp = Lr4::new(BiquadCoefs::lowpass(sr, MID_HIGH_CROSSOVER_HZ, q));
    let mut high = Lr4::new(BiquadCoefs::highpass(sr, MID_HIGH_CROSSOVER_HZ, q));
    for (l, r) in buffer.left[..len]
        .chunks(fpb)
        .zip(buffer.right[..len].chunks(fpb))
    {
        let mut b = [0f32; 3];
        let mut o = 0f32;
        for (&xl, &xr) in l.iter().zip(r) {
            o = o.max(xl.abs()).max(xr.abs());
            let m = 0.5 * (xl + xr);
            b[0] = b[0].max(low.process(m).abs());
            b[1] = b[1].max(mid_lp.process(mid_hp.process(m)).abs());
            b[2] = b[2].max(high.process(m).abs());
        }
        bins.push(b);
        overall.push(o);
    }
    WaveformPeaks {
        frames_per_bin: fpb,
        bins,
        overall,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(freq: f64) -> AudioBuffer {
        let sr = 48_000;
        let x = (0..sr as usize)
            .map(|n| {
                (0.8 * (2.0 * std::f64::consts::PI * freq * n as f64 / f64::from(sr)).sin()) as f32
            })
            .collect();
        AudioBuffer::from_mono(sr, x)
    }

    /// Band peaks averaged over the steady second half.
    fn steady(p: &WaveformPeaks) -> [f32; 3] {
        let half = &p.bins[p.bins.len() / 2..];
        let mut s = [0f32; 3];
        for b in half {
            for (a, v) in s.iter_mut().zip(b) {
                *a += v / half.len() as f32;
            }
        }
        s
    }

    #[test]
    fn low_tone_lands_in_band_zero() {
        let s = steady(&waveform_peaks(&tone(60.0), 256));
        assert!(
            s[0] > 0.7 && s[1] < 0.1 * s[0] && s[2] < 0.01 * s[0],
            "{s:?}"
        );
    }

    #[test]
    fn high_tone_lands_in_band_two() {
        let s = steady(&waveform_peaks(&tone(8_000.0), 256));
        assert!(
            s[2] > 0.7 && s[1] < 0.1 * s[2] && s[0] < 0.01 * s[2],
            "{s:?}"
        );
    }

    #[test]
    fn mid_tone_lands_in_band_one() {
        let s = steady(&waveform_peaks(&tone(800.0), 256));
        assert!(
            s[1] > 0.6 && s[1] > 3.0 * s[0] && s[1] > 3.0 * s[2],
            "{s:?}"
        );
    }

    #[test]
    fn overall_tracks_the_signal_peak_and_bin_count() {
        let p = waveform_peaks(&tone(440.0), 1000);
        assert_eq!(p.overall.len(), 48);
        assert!(p.overall.iter().all(|&v| (v - 0.8).abs() < 0.01));
    }

    #[test]
    fn zero_frames_per_bin_is_treated_as_one() {
        let p = waveform_peaks(&AudioBuffer::from_mono(48_000, vec![0.5, -0.25]), 0);
        assert_eq!((p.frames_per_bin, p.overall), (1, vec![0.5, 0.25]));
    }
}
