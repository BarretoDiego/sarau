/// Decoded audio held in memory: planar stereo `f32` at the file's own sample rate.
///
/// This is the hand-off type between `ssa-media` (decode), `ssa-analysis` and the
/// realtime players in `ssa-core`. Mono sources are duplicated to both channels;
/// sources with more than two channels keep the first two (front L/R).
/// Players never resample up front: they fold `sample_rate / engine_rate` into
/// their read step, so a 44.1 kHz FLAC plays correctly on a 48 kHz device.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct AudioBuffer {
    /// Sample rate of the material, in Hz.
    pub sample_rate: u32,
    /// Left channel samples.
    pub left: Vec<f32>,
    /// Right channel samples (same length as `left`).
    pub right: Vec<f32>,
}

impl AudioBuffer {
    /// Builds a buffer from two channels, truncating to the shorter one.
    #[must_use]
    pub fn from_stereo(sample_rate: u32, mut left: Vec<f32>, mut right: Vec<f32>) -> Self {
        let n = left.len().min(right.len());
        left.truncate(n);
        right.truncate(n);
        Self {
            sample_rate,
            left,
            right,
        }
    }

    /// Builds a buffer from a mono signal (copied to both channels).
    #[must_use]
    pub fn from_mono(sample_rate: u32, mono: Vec<f32>) -> Self {
        Self {
            sample_rate,
            right: mono.clone(),
            left: mono,
        }
    }

    /// Number of sample frames.
    #[must_use]
    pub fn frames(&self) -> usize {
        self.left.len()
    }

    /// Duration in seconds.
    #[must_use]
    pub fn duration_secs(&self) -> f64 {
        if self.sample_rate == 0 {
            0.0
        } else {
            self.frames() as f64 / f64::from(self.sample_rate)
        }
    }

    /// Mono downmix `(L + R) / 2`, used by analysis.
    #[must_use]
    pub fn to_mono(&self) -> Vec<f32> {
        self.left
            .iter()
            .zip(&self.right)
            .map(|(l, r)| (l + r) * 0.5)
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn from_stereo_truncates_to_shorter_channel() {
        let b = AudioBuffer::from_stereo(48_000, vec![0.0; 10], vec![0.0; 7]);
        assert_eq!(b.frames(), 7);
    }

    #[test]
    fn duration_uses_sample_rate() {
        let b = AudioBuffer::from_mono(44_100, vec![0.0; 44_100]);
        assert!((b.duration_secs() - 1.0).abs() < f64::EPSILON);
    }
}
