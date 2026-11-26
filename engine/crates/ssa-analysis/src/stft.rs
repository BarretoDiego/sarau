//! Short-time Fourier transform helpers shared by the detectors.

use std::f32::consts::PI;
use std::sync::Arc;

use rustfft::num_complex::Complex32;
use rustfft::{Fft, FftPlanner};

/// Magnitude STFT with a periodic Hann window.
///
/// Frame `i` is **centred** on sample `i * hop` (the signal is zero-padded on both
/// sides), so frame times are simply `i * hop / sample_rate`. The FFT plan and every
/// buffer are allocated once in [`Stft::new`]; computing a frame never allocates.
pub(crate) struct Stft {
    size: usize,
    hop: usize,
    window: Vec<f32>,
    /// Scale so a full-scale sine reads ~1.0 at its bin.
    norm: f32,
    fft: Arc<dyn Fft<f32>>,
    buf: Vec<Complex32>,
    scratch: Vec<Complex32>,
    mag: Vec<f32>,
}

impl Stft {
    /// Plans an FFT of `size` points advancing `hop` samples per frame.
    pub(crate) fn new(size: usize, hop: usize) -> Self {
        let size = size.max(2);
        let window: Vec<f32> = (0..size)
            .map(|n| 0.5 - 0.5 * (2.0 * PI * n as f32 / size as f32).cos())
            .collect();
        let sum: f32 = window.iter().sum();
        let fft = FftPlanner::new().plan_fft_forward(size);
        let scratch = vec![Complex32::default(); fft.get_inplace_scratch_len()];
        Self {
            size,
            hop: hop.max(1),
            norm: 2.0 / sum,
            window,
            fft,
            buf: vec![Complex32::default(); size],
            scratch,
            mag: vec![0.0; size / 2 + 1],
        }
    }

    /// FFT size.
    pub(crate) fn size(&self) -> usize {
        self.size
    }

    /// Number of frames needed to cover `len` samples.
    pub(crate) fn frame_count(&self, len: usize) -> usize {
        len.div_ceil(self.hop)
    }

    /// Magnitude spectrum (`size / 2 + 1` bins) of frame `index` of `signal`.
    pub(crate) fn magnitudes(&mut self, signal: &[f32], index: usize) -> &[f32] {
        let half = self.size / 2;
        let centre = index * self.hop;
        if centre >= half && centre - half + self.size <= signal.len() {
            let src = &signal[centre - half..centre - half + self.size];
            for ((b, w), x) in self.buf.iter_mut().zip(&self.window).zip(src) {
                *b = Complex32::new(x * w, 0.0);
            }
        } else {
            for (j, (b, w)) in self.buf.iter_mut().zip(&self.window).enumerate() {
                let x = (centre + j)
                    .checked_sub(half)
                    .and_then(|i| signal.get(i))
                    .copied()
                    .unwrap_or(0.0);
                *b = Complex32::new(x * w, 0.0);
            }
        }
        self.fft
            .process_with_scratch(&mut self.buf, &mut self.scratch);
        for (m, c) in self.mag.iter_mut().zip(&self.buf) {
            *m = c.norm() * self.norm;
        }
        &self.mag
    }
}

/// Spectral-flux onset envelope plus low-band side channels.
pub(crate) struct SpectralFlux {
    /// Frames per second.
    pub frame_rate: f64,
    /// Half-wave rectified log-magnitude flux over the full band (up to 16 kHz).
    pub flux: Vec<f32>,
    /// Same flux restricted to bins at or below ~200 Hz (kick drum region).
    pub low_flux: Vec<f32>,
    /// Linear magnitude sum of the bins at or below ~200 Hz.
    pub low_mag: Vec<f32>,
}

/// FFT size giving ~21–23 ms windows at the common sample rates.
pub(crate) fn analysis_fft_size(sample_rate: u32) -> usize {
    match sample_rate {
        0..=50_000 => 1024,
        50_001..=100_000 => 2048,
        _ => 4096,
    }
}

/// Log-compression factor applied to normalised magnitudes before differencing.
const LOG_GAMMA: f32 = 1000.0;

/// Computes the log-magnitude spectral flux of `mono` (Böck/Dixon style onset function).
pub(crate) fn spectral_flux(
    mono: &[f32],
    sample_rate: u32,
    size: usize,
    hop: usize,
) -> SpectralFlux {
    let mut stft = Stft::new(size, hop);
    let size = stft.size();
    let frames = stft.frame_count(mono.len());
    let bins = size / 2 + 1;
    let bin_hz = f64::from(sample_rate) / size as f64;
    let k_hi = ((16_000.0 / bin_hz) as usize).clamp(1, bins - 2);
    let k_low = ((200.0 / bin_hz).ceil() as usize).clamp(1, k_hi);

    let mut prev = vec![0f32; bins];
    let mut cur = vec![0f32; bins];
    let mut flux = Vec::with_capacity(frames);
    let mut low_flux = Vec::with_capacity(frames);
    let mut low_mag = Vec::with_capacity(frames);
    for i in 0..frames {
        let mags = stft.magnitudes(mono, i);
        for (c, m) in cur.iter_mut().zip(mags) {
            *c = (1.0 + LOG_GAMMA * m).ln();
        }
        low_mag.push(mags[1..=k_low].iter().sum());
        // SuperFlux-style: compare with the max of the neighbouring bins of the
        // previous frame, which suppresses the random flux of noisy tails.
        let mut lf = 0f32;
        let mut f = 0f32;
        for k in 1..=k_hi {
            let p = prev[k - 1].max(prev[k]).max(prev[k + 1]);
            let d = (cur[k] - p).max(0.0);
            f += d;
            if k <= k_low {
                lf += d;
            }
        }
        flux.push(f);
        low_flux.push(lf);
        std::mem::swap(&mut prev, &mut cur);
    }
    SpectralFlux {
        frame_rate: f64::from(sample_rate) / hop.max(1) as f64,
        flux,
        low_flux,
        low_mag,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_scale_sine_reads_about_one() {
        let sr = 48_000.0;
        let size = 1024;
        // Bin-centred frequency so there is no scalloping loss.
        let f = 48.0 * sr / size as f32;
        let x: Vec<f32> = (0..4096)
            .map(|n| (2.0 * PI * f * n as f32 / sr).sin())
            .collect();
        let mut stft = Stft::new(size, 256);
        let m = stft.magnitudes(&x, 8);
        assert!((m[48] - 1.0).abs() < 0.01, "{}", m[48]);
    }

    #[test]
    fn frame_count_covers_signal() {
        let stft = Stft::new(1024, 512);
        assert_eq!(stft.frame_count(1025), 3);
    }
}
