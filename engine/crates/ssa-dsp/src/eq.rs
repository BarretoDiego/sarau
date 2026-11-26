use crate::{Biquad, BiquadCoefs, Smoother};

/// Butterworth Q: two cascaded sections form a 4th-order Linkwitz-Riley split.
const BUTTERWORTH_Q: f64 = std::f64::consts::FRAC_1_SQRT_2;

/// Low/mid crossover of the DJ isolator (Hz), close to Pioneer/Allen & Heath mixers.
pub const LOW_MID_HZ: f64 = 250.0;
/// Mid/high crossover of the DJ isolator (Hz).
pub const MID_HIGH_HZ: f64 = 2_500.0;

#[derive(Clone, Copy, Debug)]
struct Lr4 {
    a: Biquad,
    b: Biquad,
}

impl Lr4 {
    fn new(coefs: BiquadCoefs) -> Self {
        Self {
            a: Biquad::new(coefs),
            b: Biquad::new(coefs),
        }
    }

    #[inline]
    fn process(&mut self, x: f32) -> f32 {
        self.b.process(self.a.process(x))
    }
}

#[derive(Clone, Copy, Debug)]
struct Channel {
    lp1: Lr4,
    hp1: Lr4,
    /// Splits the low band again at the upper crossover: `lp + hp` is the
    /// all-pass that keeps the low band in phase with the other two.
    low_ap_lp: Lr4,
    low_ap_hp: Lr4,
    lp2: Lr4,
    hp2: Lr4,
}

/// Stereo 3-band isolator EQ with full kill on every band.
///
/// Classic 3-way Linkwitz-Riley (24 dB/oct) split:
/// `low = AP₂(LP₁ x)`, `mid = LP₂(HP₁ x)`, `high = HP₂(HP₁ x)`.
/// With every gain at unity the bands sum to an all-pass: flat magnitude, as on
/// club isolators, and a kill removes the band by > 40 dB an octave away.
#[derive(Clone, Debug)]
pub struct IsolatorEq3 {
    channels: [Channel; 2],
    gains: [Smoother; 3],
}

impl IsolatorEq3 {
    /// Creates a flat EQ.
    #[must_use]
    pub fn new(sample_rate: f32) -> Self {
        let sr = f64::from(sample_rate);
        let lp1 = BiquadCoefs::lowpass(sr, LOW_MID_HZ, BUTTERWORTH_Q);
        let hp1 = BiquadCoefs::highpass(sr, LOW_MID_HZ, BUTTERWORTH_Q);
        let lp2 = BiquadCoefs::lowpass(sr, MID_HIGH_HZ, BUTTERWORTH_Q);
        let hp2 = BiquadCoefs::highpass(sr, MID_HIGH_HZ, BUTTERWORTH_Q);
        let channel = Channel {
            lp1: Lr4::new(lp1),
            hp1: Lr4::new(hp1),
            low_ap_lp: Lr4::new(lp2),
            low_ap_hp: Lr4::new(hp2),
            lp2: Lr4::new(lp2),
            hp2: Lr4::new(hp2),
        };
        Self {
            channels: [channel; 2],
            gains: [Smoother::new(1.0, 10.0, sample_rate); 3],
        }
    }

    /// Sets the linear gain of each band (`0.0` = kill, `1.0` = flat; boosts up to ~4.0).
    pub fn set_gains(&mut self, low: f32, mid: f32, high: f32) {
        for (s, g) in self.gains.iter_mut().zip([low, mid, high]) {
            s.set_target(g.max(0.0));
        }
    }

    /// Processes a stereo block in place.
    pub fn process(&mut self, left: &mut [f32], right: &mut [f32]) {
        for (l, r) in left.iter_mut().zip(right.iter_mut()) {
            let gl = self.gains[0].next_value();
            let gm = self.gains[1].next_value();
            let gh = self.gains[2].next_value();
            for (ch, x) in self.channels.iter_mut().zip([l, r]) {
                let lp = ch.lp1.process(*x);
                let low = ch.low_ap_lp.process(lp) + ch.low_ap_hp.process(lp);
                let hp = ch.hp1.process(*x);
                let mid = ch.lp2.process(hp);
                let high = ch.hp2.process(hp);
                *x = gl * low + gm * mid + gh * high;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f32::consts::TAU;

    fn tone(freq: f32, n: usize) -> Vec<f32> {
        (0..n)
            .map(|i| (TAU * freq * i as f32 / 48_000.0).sin())
            .collect()
    }

    fn tail_peak(x: &[f32]) -> f32 {
        x[x.len() / 2..].iter().fold(0.0, |m, v| m.max(v.abs()))
    }

    #[test]
    fn flat_eq_has_flat_magnitude_across_the_crossovers() {
        for freq in [60.0, 250.0, 800.0, 2_500.0, 9_000.0] {
            let mut eq = IsolatorEq3::new(48_000.0);
            let (mut l, mut r) = (tone(freq, 48_000), tone(freq, 48_000));
            eq.process(&mut l, &mut r);
            let peak = tail_peak(&l);
            assert!((peak - 1.0).abs() < 0.01, "{freq} Hz -> {peak}");
        }
    }

    #[test]
    fn low_kill_removes_bass() {
        let mut eq = IsolatorEq3::new(48_000.0);
        eq.set_gains(0.0, 1.0, 1.0);
        let (mut l, mut r) = (tone(50.0, 48_000), tone(50.0, 48_000));
        eq.process(&mut l, &mut r);
        assert!(tail_peak(&l) < 0.01, "peak {}", tail_peak(&l));
    }

    #[test]
    fn high_kill_removes_treble() {
        let mut eq = IsolatorEq3::new(48_000.0);
        eq.set_gains(1.0, 1.0, 0.0);
        let (mut l, mut r) = (tone(12_000.0, 48_000), tone(12_000.0, 48_000));
        eq.process(&mut l, &mut r);
        assert!(tail_peak(&l) < 0.01, "peak {}", tail_peak(&l));
    }
}
