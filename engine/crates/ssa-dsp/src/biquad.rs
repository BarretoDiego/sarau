use std::f64::consts::PI;

/// Normalised biquad coefficients (`a0 == 1`), computed in `f64` (RBJ cookbook).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BiquadCoefs {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
}

impl BiquadCoefs {
    /// Pass-through.
    pub const IDENTITY: Self = Self {
        b0: 1.0,
        b1: 0.0,
        b2: 0.0,
        a1: 0.0,
        a2: 0.0,
    };

    fn normalise(b0: f64, b1: f64, b2: f64, a0: f64, a1: f64, a2: f64) -> Self {
        #[expect(
            clippy::cast_possible_truncation,
            reason = "coefficients are designed in f64, run in f32"
        )]
        Self {
            b0: (b0 / a0) as f32,
            b1: (b1 / a0) as f32,
            b2: (b2 / a0) as f32,
            a1: (a1 / a0) as f32,
            a2: (a2 / a0) as f32,
        }
    }

    fn omega(sample_rate: f64, freq: f64) -> (f64, f64) {
        // Keep the cutoff strictly below Nyquist so the design never degenerates.
        let w = 2.0 * PI * freq.clamp(1.0, sample_rate * 0.49) / sample_rate;
        (w.cos(), w.sin())
    }

    /// Second-order low-pass.
    #[must_use]
    pub fn lowpass(sample_rate: f64, freq: f64, q: f64) -> Self {
        let (cos, sin) = Self::omega(sample_rate, freq);
        let alpha = sin / (2.0 * q);
        let b1 = 1.0 - cos;
        Self::normalise(b1 / 2.0, b1, b1 / 2.0, 1.0 + alpha, -2.0 * cos, 1.0 - alpha)
    }

    /// Second-order high-pass.
    #[must_use]
    pub fn highpass(sample_rate: f64, freq: f64, q: f64) -> Self {
        let (cos, sin) = Self::omega(sample_rate, freq);
        let alpha = sin / (2.0 * q);
        let b0 = (1.0 + cos) / 2.0;
        Self::normalise(b0, -(1.0 + cos), b0, 1.0 + alpha, -2.0 * cos, 1.0 - alpha)
    }

    /// Peaking (bell) filter: `gain_db` around `freq` with bandwidth set by `q`.
    #[must_use]
    pub fn peaking(sample_rate: f64, freq: f64, q: f64, gain_db: f64) -> Self {
        let a = 10f64.powf(gain_db / 40.0);
        let (cos, sin) = Self::omega(sample_rate, freq);
        let alpha = sin / (2.0 * q);
        Self::normalise(
            1.0 + alpha * a,
            -2.0 * cos,
            1.0 - alpha * a,
            1.0 + alpha / a,
            -2.0 * cos,
            1.0 - alpha / a,
        )
    }

    /// Low shelf with `gain_db` below `freq`.
    #[must_use]
    pub fn low_shelf(sample_rate: f64, freq: f64, q: f64, gain_db: f64) -> Self {
        let a = 10f64.powf(gain_db / 40.0);
        let (cos, sin) = Self::omega(sample_rate, freq);
        let alpha = sin / (2.0 * q);
        let sqa = 2.0 * a.sqrt() * alpha;
        Self::normalise(
            a * ((a + 1.0) - (a - 1.0) * cos + sqa),
            2.0 * a * ((a - 1.0) - (a + 1.0) * cos),
            a * ((a + 1.0) - (a - 1.0) * cos - sqa),
            (a + 1.0) + (a - 1.0) * cos + sqa,
            -2.0 * ((a - 1.0) + (a + 1.0) * cos),
            (a + 1.0) + (a - 1.0) * cos - sqa,
        )
    }

    /// High shelf with `gain_db` above `freq` (used by the loudness K-weighting).
    #[must_use]
    pub fn high_shelf(sample_rate: f64, freq: f64, q: f64, gain_db: f64) -> Self {
        let a = 10f64.powf(gain_db / 40.0);
        let (cos, sin) = Self::omega(sample_rate, freq);
        let alpha = sin / (2.0 * q);
        let sqa = 2.0 * a.sqrt() * alpha;
        Self::normalise(
            a * ((a + 1.0) + (a - 1.0) * cos + sqa),
            -2.0 * a * ((a - 1.0) + (a + 1.0) * cos),
            a * ((a + 1.0) + (a - 1.0) * cos - sqa),
            (a + 1.0) - (a - 1.0) * cos + sqa,
            2.0 * ((a - 1.0) - (a + 1.0) * cos),
            (a + 1.0) - (a - 1.0) * cos - sqa,
        )
    }
}

/// Transposed direct form II biquad for one channel.
#[derive(Clone, Copy, Debug)]
pub struct Biquad {
    coefs: BiquadCoefs,
    z1: f32,
    z2: f32,
}

impl Default for Biquad {
    fn default() -> Self {
        Self::new(BiquadCoefs::IDENTITY)
    }
}

impl Biquad {
    /// Creates a filter with cleared state.
    #[must_use]
    pub const fn new(coefs: BiquadCoefs) -> Self {
        Self {
            coefs,
            z1: 0.0,
            z2: 0.0,
        }
    }

    /// Replaces the coefficients, keeping the state (click-free for small changes).
    pub fn set_coefs(&mut self, coefs: BiquadCoefs) {
        self.coefs = coefs;
    }

    /// Clears the filter memory.
    pub fn reset(&mut self) {
        self.z1 = 0.0;
        self.z2 = 0.0;
    }

    /// Filters one sample.
    #[inline]
    pub fn process(&mut self, x: f32) -> f32 {
        let c = &self.coefs;
        let y = c.b0 * x + self.z1;
        self.z1 = c.b1 * x - c.a1 * y + self.z2;
        self.z2 = c.b2 * x - c.a2 * y;
        // Flush denormals: long silent tails otherwise cost CPU on x86.
        if self.z1.abs() < 1e-20 {
            self.z1 = 0.0;
        }
        if self.z2.abs() < 1e-20 {
            self.z2 = 0.0;
        }
        y
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn steady_gain(coefs: BiquadCoefs, freq: f64, sr: f64) -> f32 {
        let mut f = Biquad::new(coefs);
        let mut peak = 0f32;
        for n in 0..(sr as usize) {
            #[expect(clippy::cast_possible_truncation, reason = "test signal")]
            let x = (2.0 * PI * freq * n as f64 / sr).sin() as f32;
            let y = f.process(x);
            if n > sr as usize / 2 {
                peak = peak.max(y.abs());
            }
        }
        peak
    }

    #[test]
    fn lowpass_passes_low_frequencies() {
        let g = steady_gain(
            BiquadCoefs::lowpass(48_000.0, 1_000.0, 0.707),
            50.0,
            48_000.0,
        );
        assert!((g - 1.0).abs() < 0.01, "gain {g}");
    }

    #[test]
    fn lowpass_attenuates_two_octaves_above_cutoff_by_about_24_db() {
        let g = steady_gain(
            BiquadCoefs::lowpass(48_000.0, 1_000.0, 0.707),
            4_000.0,
            48_000.0,
        );
        assert!(g < 0.07, "gain {g}");
    }

    #[test]
    fn highpass_blocks_low_frequencies() {
        let g = steady_gain(
            BiquadCoefs::highpass(48_000.0, 1_000.0, 0.707),
            50.0,
            48_000.0,
        );
        assert!(g < 0.01, "gain {g}");
    }
}
