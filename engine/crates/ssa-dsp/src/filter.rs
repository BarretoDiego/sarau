use crate::{Biquad, BiquadCoefs, Smoother};

/// Knob values closer to the centre than this bypass the filter.
const DEAD_ZONE: f32 = 0.02;
/// Resonance of the DJ filter (a little bite, no self-oscillation).
const RESONANCE: f64 = 0.9;
/// Coefficients are recomputed every this many samples while the knob moves.
const UPDATE_INTERVAL: usize = 32;

/// One-knob DJ filter: left of centre is a low-pass, right of centre a high-pass.
#[derive(Clone, Debug)]
pub struct DjFilter {
    sample_rate: f64,
    knob: Smoother,
    filters: [Biquad; 2],
    /// `-1` low-pass, `0` bypass, `1` high-pass — the mode the filter state belongs to.
    mode: i8,
    countdown: usize,
}

impl DjFilter {
    /// Creates a bypassed filter.
    #[must_use]
    pub fn new(sample_rate: f32) -> Self {
        Self {
            sample_rate: f64::from(sample_rate),
            knob: Smoother::new(0.0, 15.0, sample_rate),
            filters: [Biquad::default(); 2],
            mode: 0,
            countdown: 0,
        }
    }

    /// Sets the knob position in `[-1, 1]`.
    pub fn set_knob(&mut self, value: f32) {
        self.knob.set_target(value.clamp(-1.0, 1.0));
    }

    fn coefs_for(&self, knob: f32) -> (i8, BiquadCoefs) {
        let amount = f64::from((knob.abs() - DEAD_ZONE) / (1.0 - DEAD_ZONE)).clamp(0.0, 1.0);
        if knob < -DEAD_ZONE {
            // 20 kHz down to 60 Hz, exponential so the knob feels even.
            let f = 20_000.0 * (60.0f64 / 20_000.0).powf(amount);
            (-1, BiquadCoefs::lowpass(self.sample_rate, f, RESONANCE))
        } else if knob > DEAD_ZONE {
            let f = 20.0 * (8_000.0f64 / 20.0).powf(amount);
            (1, BiquadCoefs::highpass(self.sample_rate, f, RESONANCE))
        } else {
            (0, BiquadCoefs::IDENTITY)
        }
    }

    /// Processes a stereo block in place.
    pub fn process(&mut self, left: &mut [f32], right: &mut [f32]) {
        if self.mode == 0
            && self.knob.target().abs() <= DEAD_ZONE
            && self.knob.next_value().abs() <= DEAD_ZONE
        {
            return;
        }
        for (l, r) in left.iter_mut().zip(right.iter_mut()) {
            let knob = self.knob.next_value();
            if self.countdown == 0 {
                self.countdown = UPDATE_INTERVAL;
                let (mode, coefs) = self.coefs_for(knob);
                if mode != self.mode {
                    // Crossing the centre: the old state belongs to the other filter type.
                    for f in &mut self.filters {
                        f.reset();
                    }
                    self.mode = mode;
                }
                for f in &mut self.filters {
                    f.set_coefs(coefs);
                }
            }
            self.countdown -= 1;
            *l = self.filters[0].process(*l);
            *r = self.filters[1].process(*r);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f32::consts::TAU;

    fn run(knob: f32, freq: f32) -> f32 {
        let mut f = DjFilter::new(48_000.0);
        f.set_knob(knob);
        let mut l: Vec<f32> = (0..48_000)
            .map(|i| (TAU * freq * i as f32 / 48_000.0).sin())
            .collect();
        let mut r = l.clone();
        f.process(&mut l, &mut r);
        l[24_000..].iter().fold(0.0, |m, v| m.max(v.abs()))
    }

    #[test]
    fn centre_is_transparent() {
        assert!((run(0.0, 5_000.0) - 1.0).abs() < 1e-3);
    }

    #[test]
    fn full_left_is_a_low_pass() {
        assert!(run(-1.0, 5_000.0) < 0.01);
    }

    #[test]
    fn full_right_is_a_high_pass() {
        assert!(run(1.0, 100.0) < 0.01);
    }
}
