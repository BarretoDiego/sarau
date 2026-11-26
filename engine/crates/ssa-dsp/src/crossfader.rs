use std::f32::consts::FRAC_PI_2;

/// Crossfader response, as on club mixers.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum CrossfaderCurve {
    /// Constant power: no volume dip in the middle. Default for blends.
    #[default]
    Smooth,
    /// Constant amplitude (sum of gains is 1): audible dip at the centre.
    Linear,
    /// Both sides at full volume except the last few millimetres: scratch cut.
    Scratch,
}

/// Width of the cut zone for [`CrossfaderCurve::Scratch`], as a fraction of the throw.
const SCRATCH_CUT: f32 = 0.04;

/// Returns `(gain_a, gain_b)` for a crossfader position in `[-1, 1]` (`-1` = full A).
#[must_use]
pub fn crossfader_gains(position: f32, curve: CrossfaderCurve) -> (f32, f32) {
    let t = ((position.clamp(-1.0, 1.0) + 1.0) * 0.5).clamp(0.0, 1.0);
    match curve {
        CrossfaderCurve::Smooth => ((t * FRAC_PI_2).cos(), (t * FRAC_PI_2).sin()),
        CrossfaderCurve::Linear => (1.0 - t, t),
        CrossfaderCurve::Scratch => {
            let a = ((1.0 - t) / SCRATCH_CUT).min(1.0);
            let b = (t / SCRATCH_CUT).min(1.0);
            (a, b)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn smooth_curve_keeps_constant_power() {
        for i in 0..=20 {
            let (a, b) = crossfader_gains(-1.0 + i as f32 * 0.1, CrossfaderCurve::Smooth);
            assert!((a * a + b * b - 1.0).abs() < 1e-5);
        }
    }

    #[test]
    fn extremes_fully_cut_the_other_side() {
        for curve in [
            CrossfaderCurve::Smooth,
            CrossfaderCurve::Linear,
            CrossfaderCurve::Scratch,
        ] {
            let (_, b) = crossfader_gains(-1.0, curve);
            let (a, _) = crossfader_gains(1.0, curve);
            assert!(a.abs() < 1e-6 && b.abs() < 1e-6, "{curve:?}");
        }
    }

    #[test]
    fn scratch_curve_is_full_on_both_sides_at_centre() {
        assert_eq!(crossfader_gains(0.0, CrossfaderCurve::Scratch), (1.0, 1.0));
    }

    #[test]
    fn linear_curve_halves_both_at_centre() {
        assert_eq!(crossfader_gains(0.0, CrossfaderCurve::Linear), (0.5, 0.5));
    }
}
