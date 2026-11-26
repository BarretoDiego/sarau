/// Stereo-linked sample-peak limiter for the master bus.
///
/// Zero attack: the gain drops instantly to whatever keeps the sample under the
/// ceiling, so the output can never exceed it; release is a smooth exponential.
/// It is a safety net for the DJ master, not a mastering limiter (no lookahead,
/// sample peak rather than true peak — true peak is tracked in `ssa-analysis`).
#[derive(Clone, Copy, Debug)]
pub struct PeakLimiter {
    ceiling: f32,
    gain: f32,
    release: f32,
}

impl PeakLimiter {
    /// Creates a limiter with `ceiling_db` (e.g. `-1.0`) and a release time.
    #[must_use]
    pub fn new(ceiling_db: f32, release_ms: f32, sample_rate: f32) -> Self {
        let samples = (release_ms * 0.001 * sample_rate).max(1.0);
        Self {
            ceiling: crate::db_to_gain(ceiling_db),
            gain: 1.0,
            release: 1.0 - (-1.0 / samples).exp(),
        }
    }

    /// Current gain reduction as a linear factor (1.0 = not limiting), for metering.
    #[must_use]
    pub fn gain(&self) -> f32 {
        self.gain
    }

    /// Processes a stereo block in place.
    pub fn process(&mut self, left: &mut [f32], right: &mut [f32]) {
        for (l, r) in left.iter_mut().zip(right.iter_mut()) {
            let peak = l.abs().max(r.abs());
            let needed = if peak > self.ceiling {
                self.ceiling / peak
            } else {
                1.0
            };
            let released = self.gain + (1.0 - self.gain) * self.release;
            self.gain = released.min(needed);
            *l *= self.gain;
            *r *= self.gain;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_never_exceeds_ceiling() {
        let mut lim = PeakLimiter::new(-1.0, 50.0, 48_000.0);
        let mut l: Vec<f32> = (0..4_800)
            .map(|i| if i % 7 == 0 { 3.0 } else { 0.5 })
            .collect();
        let mut r = l.clone();
        lim.process(&mut l, &mut r);
        let ceiling = crate::db_to_gain(-1.0);
        assert!(l.iter().all(|v| v.abs() <= ceiling + 1e-6));
    }

    #[test]
    fn quiet_signal_passes_untouched() {
        let mut lim = PeakLimiter::new(-1.0, 50.0, 48_000.0);
        let mut l = vec![0.25f32; 512];
        let mut r = l.clone();
        lim.process(&mut l, &mut r);
        assert!(l.iter().all(|v| (*v - 0.25).abs() < f32::EPSILON));
    }
}
