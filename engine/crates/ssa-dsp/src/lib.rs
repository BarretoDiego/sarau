//! Realtime-safe DSP building blocks shared by the Sarau modes (DJ, Pads, Studio).
//!
//! Every type here is allocation-free after construction, so it can run on the
//! audio thread (`docs/creative/audio-engine.md` §3.2).

mod biquad;
mod buffer;
mod crossfader;
mod eq;
mod filter;
mod limiter;
mod parametric;
mod smoother;

pub use biquad::{Biquad, BiquadCoefs};
pub use buffer::AudioBuffer;
pub use crossfader::{CrossfaderCurve, crossfader_gains};
pub use eq::IsolatorEq3;
pub use filter::DjFilter;
pub use limiter::PeakLimiter;
pub use parametric::{EqBand, EqBandKind, EqPreset, MAX_EQ_BANDS, ParametricEq};
pub use smoother::Smoother;

/// Converts decibels to a linear gain factor.
#[inline]
#[must_use]
pub fn db_to_gain(db: f32) -> f32 {
    10f32.powf(db / 20.0)
}

/// Converts a linear gain factor to decibels (silence maps to `-inf`).
#[inline]
#[must_use]
pub fn gain_to_db(gain: f32) -> f32 {
    20.0 * gain.log10()
}

/// 4-point, 3rd-order Hermite interpolation between `x0` and `x1` at fraction `t` in `[0, 1)`.
///
/// Used by the deck and sampler varispeed readers: cheap, smooth and without the
/// zipper of linear interpolation when the rate changes continuously (scratch).
#[inline]
#[must_use]
pub fn hermite(xm1: f32, x0: f32, x1: f32, x2: f32, t: f32) -> f32 {
    let c = (x1 - xm1) * 0.5;
    let v = x0 - x1;
    let w = c + v;
    let a = w + v + (x2 - x0) * 0.5;
    let b = w + a;
    (((a * t) - b) * t + c) * t + x0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hermite_hits_sample_points() {
        assert!((hermite(0.0, 1.0, 2.0, 3.0, 0.0) - 1.0).abs() < 1e-6);
    }

    #[test]
    fn hermite_is_exact_on_lines() {
        assert!((hermite(0.0, 1.0, 2.0, 3.0, 0.5) - 1.5).abs() < 1e-6);
    }

    #[test]
    fn db_round_trip() {
        assert!((gain_to_db(db_to_gain(-6.0)) + 6.0).abs() < 1e-4);
    }
}
