/// One-pole parameter smoother: removes zipper noise from knob and fader moves.
#[derive(Clone, Copy, Debug)]
pub struct Smoother {
    // f64 state: in f32 a slow glide stalls short of the target once the
    // per-sample step drops below half an ulp.
    value: f64,
    target: f64,
    coef: f64,
}

impl Smoother {
    /// Creates a smoother that settles to ~63% of a step in `time_ms`.
    #[must_use]
    pub fn new(initial: f32, time_ms: f32, sample_rate: f32) -> Self {
        let samples = f64::from(time_ms * 0.001 * sample_rate).max(1.0);
        let initial = f64::from(initial);
        Self {
            value: initial,
            target: initial,
            coef: 1.0 - (-1.0 / samples).exp(),
        }
    }

    /// Sets the value to glide towards.
    pub fn set_target(&mut self, target: f32) {
        self.target = f64::from(target);
    }

    /// Jumps straight to `value` (used on load/reset, never mid-playback).
    pub fn snap(&mut self, value: f32) {
        self.value = f64::from(value);
        self.target = self.value;
    }

    /// The value the smoother is gliding towards.
    #[must_use]
    #[expect(
        clippy::cast_possible_truncation,
        reason = "state is f64 only for precision"
    )]
    pub fn target(&self) -> f32 {
        self.target as f32
    }

    /// Current value without advancing.
    #[must_use]
    #[expect(
        clippy::cast_possible_truncation,
        reason = "state is f64 only for precision"
    )]
    pub fn current(&self) -> f32 {
        self.value as f32
    }

    /// Advances one sample and returns the smoothed value.
    #[inline]
    #[expect(
        clippy::cast_possible_truncation,
        reason = "state is f64 only for precision"
    )]
    pub fn next_value(&mut self) -> f32 {
        self.value += (self.target - self.value) * self.coef;
        if (self.target - self.value).abs() < 1e-7 {
            self.value = self.target;
        }
        self.value as f32
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn smoother_converges_to_target() {
        let mut s = Smoother::new(0.0, 5.0, 48_000.0);
        s.set_target(1.0);
        let mut v = 0.0;
        for _ in 0..48_000 {
            v = s.next_value();
        }
        assert!((v - 1.0).abs() < f32::EPSILON);
    }

    #[test]
    fn smoother_does_not_jump_on_first_sample() {
        let mut s = Smoother::new(0.0, 5.0, 48_000.0);
        s.set_target(1.0);
        assert!(s.next_value() < 0.01);
    }
}
