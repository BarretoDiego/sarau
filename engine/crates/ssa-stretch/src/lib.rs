//! Keylock / time-stretch for Sarau, wrapping Signalsmith Stretch (MIT).
//!
//! The deck asks for `out_frames` of output at a playback `rate`; the stretcher
//! consumes `input_frames_for(out_frames, rate)` frames of source audio and keeps
//! the pitch. All buffers are interleaved stereo and pre-allocated by the caller.
//! Signalsmith allocates only when configured, never in `process`.

use signalsmith_stretch::Stretch;

/// Quality/CPU trade-off.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum StretchQuality {
    /// Signalsmith "default" preset: best quality, for iPad/Mac and offline render.
    #[default]
    High,
    /// Signalsmith "cheaper" preset: for phones with two or more keylocked decks.
    Economy,
}

/// Stereo pitch-preserving time stretcher.
pub struct KeylockStretcher {
    inner: Stretch,
    /// Fractional input frames carried between blocks so the long-run read rate is exact.
    carry: f64,
}

impl std::fmt::Debug for KeylockStretcher {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KeylockStretcher")
            .field("latency_frames", &self.latency_frames())
            .finish()
    }
}

impl KeylockStretcher {
    /// Creates a stereo stretcher for `sample_rate` (the rate of the source material).
    #[must_use]
    pub fn new(sample_rate: u32, quality: StretchQuality) -> Self {
        let inner = match quality {
            StretchQuality::High => Stretch::preset_default(2, sample_rate),
            StretchQuality::Economy => Stretch::preset_cheaper(2, sample_rate),
        };
        Self { inner, carry: 0.0 }
    }

    /// Total latency (input + output), in frames. The deck uses it to report the
    /// audible position and to keep SYNC phase-aligned when keylock is toggled.
    #[must_use]
    pub fn latency_frames(&self) -> usize {
        self.inner.input_latency() + self.inner.output_latency()
    }

    /// Input-side latency in frames: how far the read head runs ahead of what is heard.
    #[must_use]
    pub fn input_latency_frames(&self) -> usize {
        self.inner.input_latency()
    }

    /// Output-side latency in frames (at output rate).
    #[must_use]
    pub fn output_latency_frames(&self) -> usize {
        self.inner.output_latency()
    }

    /// Input frames to read to produce `out_frames` at `rate` (`rate > 0`).
    ///
    /// Keeps the fractional remainder so that, over many blocks, the number of
    /// input frames consumed equals `out_frames × rate` exactly (no drift in SYNC).
    pub fn input_frames_for(&mut self, out_frames: usize, rate: f64) -> usize {
        let exact = out_frames as f64 * rate.abs() + self.carry;
        let whole = exact.floor();
        self.carry = exact - whole;
        #[expect(
            clippy::cast_possible_truncation,
            clippy::cast_sign_loss,
            reason = "non-negative, bounded by block size × max rate"
        )]
        let frames = whole as usize;
        frames
    }

    /// Stretches interleaved stereo `input` into interleaved stereo `output`.
    pub fn process(&mut self, input: &[f32], output: &mut [f32]) {
        self.inner.process(input, output);
    }

    /// Clears internal state after a jump (seek, hot cue, loop wrap) so old audio
    /// does not bleed into the new position. `preroll` is source audio *before* the
    /// new position (interleaved), which primes the stretcher without a gap.
    pub fn reset_at(&mut self, preroll: &[f32], rate: f64) {
        self.inner.reset();
        self.carry = 0.0;
        if !preroll.is_empty() {
            self.inner.seek(preroll, rate);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f32::consts::TAU;

    fn interleaved_tone(freq: f32, sr: u32, frames: usize) -> Vec<f32> {
        (0..frames)
            .flat_map(|i| {
                let v = (TAU * freq * i as f32 / sr as f32).sin() * 0.5;
                [v, v]
            })
            .collect()
    }

    /// Zero-crossing frequency estimate of the left channel.
    fn estimate_freq(interleaved: &[f32], sr: u32) -> f32 {
        let left: Vec<f32> = interleaved.iter().step_by(2).copied().collect();
        let crossings = left
            .windows(2)
            .filter(|w| w[0] <= 0.0 && w[1] > 0.0)
            .count();
        crossings as f32 * sr as f32 / left.len() as f32
    }

    #[test]
    fn input_frames_track_the_rate_without_drift() {
        let mut s = KeylockStretcher::new(48_000, StretchQuality::Economy);
        let total: usize = (0..1_000).map(|_| s.input_frames_for(256, 1.07)).sum();
        let expected = 256.0 * 1_000.0 * 1.07;
        assert!(
            (total as f64 - expected).abs() <= 1.0,
            "{total} vs {expected}"
        );
    }

    #[test]
    fn keylock_keeps_pitch_when_speeding_up() {
        let sr = 48_000;
        let mut s = KeylockStretcher::new(sr, StretchQuality::High);
        let source = interleaved_tone(440.0, sr, sr as usize * 4);
        let block = 512;
        let mut out = vec![0f32; block * 2];
        let mut collected = Vec::new();
        let mut read = 0usize;
        while read < source.len() / 2 - 4_096 {
            let n = s.input_frames_for(block, 1.25);
            s.process(&source[read * 2..(read + n) * 2], &mut out);
            read += n;
            collected.extend_from_slice(&out);
        }
        // Skip the latency/warm-up and measure the steady part.
        let steady = &collected[collected.len() / 3..];
        let f = estimate_freq(steady, sr);
        assert!((f - 440.0).abs() < 6.0, "measured {f} Hz");
    }

    #[test]
    fn reports_non_zero_latency() {
        assert!(KeylockStretcher::new(44_100, StretchQuality::High).latency_frames() > 0);
    }
}
