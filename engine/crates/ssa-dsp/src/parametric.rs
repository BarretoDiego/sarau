use crate::{Biquad, BiquadCoefs, Smoother, db_to_gain};

/// Maximum bands of [`ParametricEq`] (10 covers graphic presets and AutoEq profiles).
pub const MAX_EQ_BANDS: usize = 10;

/// Shape of one EQ band.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum EqBandKind {
    /// Bell around the frequency.
    #[default]
    Peak,
    /// Shelf below the frequency.
    LowShelf,
    /// Shelf above the frequency.
    HighShelf,
    /// 12 dB/oct low-pass (gain ignored).
    LowPass,
    /// 12 dB/oct high-pass (gain ignored).
    HighPass,
}

/// One band of the listening EQ.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct EqBand {
    /// Filter shape.
    pub kind: EqBandKind,
    /// Centre/corner frequency in Hz.
    pub freq_hz: f32,
    /// Gain in dB (peak and shelves).
    pub gain_db: f32,
    /// Quality factor.
    pub q: f32,
    /// Disabled bands cost nothing.
    pub enabled: bool,
}

impl Default for EqBand {
    fn default() -> Self {
        Self {
            kind: EqBandKind::Peak,
            freq_hz: 1_000.0,
            gain_db: 0.0,
            q: std::f32::consts::FRAC_1_SQRT_2,
            enabled: false,
        }
    }
}

/// Full EQ setting: bands plus pre-amp (negative pre-amp avoids clipping when boosting,
/// as AutoEq profiles specify).
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct EqPreset {
    /// Up to [`MAX_EQ_BANDS`] bands; unused ones disabled.
    pub bands: [EqBand; MAX_EQ_BANDS],
    /// Gain applied before the bands, in dB.
    pub preamp_db: f32,
}

impl EqPreset {
    /// Builds a preset from a slice of bands (extra bands beyond the maximum are ignored).
    #[must_use]
    pub fn from_bands(preamp_db: f32, bands: &[EqBand]) -> Self {
        let mut preset = Self {
            preamp_db,
            ..Self::default()
        };
        for (slot, band) in preset.bands.iter_mut().zip(bands) {
            *slot = *band;
        }
        preset
    }
}

/// Stereo parametric EQ for the listening chain (master and/or headphone cue).
///
/// Realtime-safe: `set_preset` only recomputes coefficients (no allocation), so it can be
/// applied from a command on the audio thread. The pre-amp glides to avoid clicks.
#[derive(Clone, Debug)]
pub struct ParametricEq {
    sample_rate: f64,
    filters: [[Biquad; MAX_EQ_BANDS]; 2],
    active: [bool; MAX_EQ_BANDS],
    preamp: Smoother,
    bypass: bool,
}

impl ParametricEq {
    /// Creates a flat, bypassed EQ.
    #[must_use]
    pub fn new(sample_rate: f32) -> Self {
        Self {
            sample_rate: f64::from(sample_rate),
            filters: [[Biquad::default(); MAX_EQ_BANDS]; 2],
            active: [false; MAX_EQ_BANDS],
            preamp: Smoother::new(1.0, 20.0, sample_rate),
            bypass: true,
        }
    }

    /// Applies a preset. Bands that change shape get their state cleared.
    pub fn set_preset(&mut self, preset: &EqPreset) {
        let sr = self.sample_rate;
        for (i, band) in preset.bands.iter().enumerate() {
            let (freq, q, gain) = (
                f64::from(band.freq_hz),
                f64::from(band.q.max(0.05)),
                f64::from(band.gain_db),
            );
            let coefs = match band.kind {
                EqBandKind::Peak => BiquadCoefs::peaking(sr, freq, q, gain),
                EqBandKind::LowShelf => BiquadCoefs::low_shelf(sr, freq, q, gain),
                EqBandKind::HighShelf => BiquadCoefs::high_shelf(sr, freq, q, gain),
                EqBandKind::LowPass => BiquadCoefs::lowpass(sr, freq, q),
                EqBandKind::HighPass => BiquadCoefs::highpass(sr, freq, q),
            };
            let flat_bell = matches!(
                band.kind,
                EqBandKind::Peak | EqBandKind::LowShelf | EqBandKind::HighShelf
            ) && band.gain_db.abs() < 0.01;
            let on = band.enabled && !flat_bell;
            for ch in &mut self.filters {
                if on && !self.active[i] {
                    ch[i].reset();
                }
                ch[i].set_coefs(coefs);
            }
            self.active[i] = on;
        }
        self.preamp.set_target(db_to_gain(preset.preamp_db));
        self.bypass = !self.active.iter().any(|a| *a) && preset.preamp_db.abs() < 0.01;
    }

    /// Turns the whole EQ off without losing the preset (A/B comparison).
    pub fn set_bypass(&mut self, bypass: bool) {
        self.bypass = bypass;
    }

    /// Processes a stereo block in place.
    pub fn process(&mut self, left: &mut [f32], right: &mut [f32]) {
        if self.bypass {
            return;
        }
        for (l, r) in left.iter_mut().zip(right.iter_mut()) {
            let pre = self.preamp.next_value();
            for (ch, x) in self.filters.iter_mut().zip([l, r]) {
                let mut v = *x * pre;
                for (f, on) in ch.iter_mut().zip(self.active) {
                    if on {
                        v = f.process(v);
                    }
                }
                *x = v;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f32::consts::TAU;

    fn gain_at(eq: &mut ParametricEq, freq: f32) -> f32 {
        let mut l: Vec<f32> = (0..48_000)
            .map(|i| (TAU * freq * i as f32 / 48_000.0).sin())
            .collect();
        let mut r = l.clone();
        eq.process(&mut l, &mut r);
        crate::gain_to_db(l[24_000..].iter().fold(0.0, |m, v| m.max(v.abs())))
    }

    #[test]
    fn peak_band_boosts_its_centre_frequency() {
        let mut eq = ParametricEq::new(48_000.0);
        let band = EqBand {
            kind: EqBandKind::Peak,
            freq_hz: 1_000.0,
            gain_db: 6.0,
            q: 1.0,
            enabled: true,
        };
        eq.set_preset(&EqPreset::from_bands(0.0, &[band]));
        assert!((gain_at(&mut eq, 1_000.0) - 6.0).abs() < 0.1);
    }

    #[test]
    fn peak_band_leaves_distant_frequencies_alone() {
        let mut eq = ParametricEq::new(48_000.0);
        let band = EqBand {
            kind: EqBandKind::Peak,
            freq_hz: 1_000.0,
            gain_db: 6.0,
            q: 2.0,
            enabled: true,
        };
        eq.set_preset(&EqPreset::from_bands(0.0, &[band]));
        assert!(gain_at(&mut eq, 60.0).abs() < 0.2);
    }

    #[test]
    fn low_shelf_lifts_bass() {
        let mut eq = ParametricEq::new(48_000.0);
        let band = EqBand {
            kind: EqBandKind::LowShelf,
            freq_hz: 105.0,
            gain_db: 5.0,
            q: 0.7,
            enabled: true,
        };
        eq.set_preset(&EqPreset::from_bands(0.0, &[band]));
        assert!((gain_at(&mut eq, 30.0) - 5.0).abs() < 0.3);
    }

    #[test]
    fn preamp_applies_negative_headroom() {
        let mut eq = ParametricEq::new(48_000.0);
        eq.set_preset(&EqPreset::from_bands(-6.0, &[]));
        assert!((gain_at(&mut eq, 1_000.0) + 6.0).abs() < 0.05);
    }

    #[test]
    fn flat_preset_is_bypassed_bit_exact() {
        let mut eq = ParametricEq::new(48_000.0);
        eq.set_preset(&EqPreset::default());
        let mut l = vec![0.3f32; 64];
        let mut r = l.clone();
        eq.process(&mut l, &mut r);
        assert!(l.iter().all(|v| (*v - 0.3).abs() < f32::EPSILON));
    }
}
