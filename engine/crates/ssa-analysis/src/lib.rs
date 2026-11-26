//! Offline audio analysis for Sarau (DJ, Pads, Studio) and the Acervo homelab worker.
//!
//! The same detectors run on every client and on the Linux server, so results never
//! differ between devices (`docs/creative/dj.md` §2.6). The crate is pure Rust with no
//! audio-device dependencies and only permissively licensed crates (`rustfft`, and
//! `serde` behind the optional `serde` feature). No code from GPL analysers (Mixxx,
//! Essentia, libKeyFinder, aubio, Rubber Band) is used; the algorithms are textbook
//! ones, described in each module.
//!
//! | Function | Output |
//! |---|---|
//! | [`detect_beatgrid`] | BPM, beats, downbeats (constant tempo, 4/4) |
//! | [`detect_key`] | tonic + mode, Camelot code |
//! | [`detect_onsets`] | transient positions for pad chopping |
//! | [`waveform_peaks`] | 3-band peaks for scrolling waveforms |
//! | [`integrated_loudness`], [`true_peak_dbtp`] | EBU R128 / BS.1770-4 |
//! | [`analyze_track`] | all of the above for a decoded track |
//!
//! Known limitations: the beat grid assumes a constant tempo and 4/4 (tracks with
//! tempo drift get the best constant fit and a lower confidence); tempo octave is
//! resolved inside the requested [`TempoRange`], so material whose half or double
//! tempo is also in range (e.g. 87 vs 174 BPM with busy hats) may land on either; key
//! detection reports a single global key (no modulation tracking).

mod beat;
mod key;
mod loudness;
mod onset;
mod peaks;
mod stft;
#[cfg(test)]
mod testsignals;

pub use beat::{BeatGrid, TempoRange, detect_beatgrid};
pub use key::{KeyEstimate, KeyMode, detect_key};
pub use loudness::{TRUE_PEAK_FLOOR_DBTP, integrated_loudness, true_peak_dbtp};
pub use onset::detect_onsets;
pub use peaks::{LOW_MID_CROSSOVER_HZ, MID_HIGH_CROSSOVER_HZ, WaveformPeaks, waveform_peaks};

use ssa_dsp::AudioBuffer;

/// Frames per waveform bin used by [`analyze_track`] (~172 bins/s at 44.1 kHz).
pub const TRACK_PEAK_FRAMES_PER_BIN: usize = 256;

/// Everything the library and the DJ decks need about a track.
#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct TrackAnalysis {
    /// Duration in seconds.
    pub duration_secs: f64,
    /// Beat grid (default DJ tempo range), if a pulse was found.
    pub beatgrid: Option<BeatGrid>,
    /// Musical key, if pitched content was found.
    pub key: Option<KeyEstimate>,
    /// Integrated loudness in LUFS, `None` for silence or very short material.
    pub loudness_lufs: Option<f64>,
    /// True peak in dBTP ([`TRUE_PEAK_FLOOR_DBTP`] for silence).
    pub true_peak_dbtp: f32,
    /// Waveform peaks at [`TRACK_PEAK_FRAMES_PER_BIN`] frames per bin.
    pub peaks: WaveformPeaks,
}

/// Runs every analysis on a decoded track (beat grid with [`TempoRange::default`]).
#[must_use]
pub fn analyze_track(buffer: &AudioBuffer) -> TrackAnalysis {
    let mono = buffer.to_mono();
    TrackAnalysis {
        duration_secs: buffer.duration_secs(),
        beatgrid: detect_beatgrid(&mono, buffer.sample_rate, TempoRange::default()),
        key: detect_key(&mono, buffer.sample_rate),
        loudness_lufs: integrated_loudness(buffer),
        true_peak_dbtp: true_peak_dbtp(buffer),
        peaks: waveform_peaks(buffer, TRACK_PEAK_FRAMES_PER_BIN),
    }
}

#[cfg(test)]
mod tests {
    #![expect(clippy::expect_used, reason = "tests")]

    use super::*;
    use crate::testsignals::{DrumTrack, progression};

    /// Drums + C major chords, stereo.
    fn song(sr: u32, secs: f64) -> AudioBuffer {
        let mut t = DrumTrack::new(124.0, secs);
        t.offset = 0.2;
        t.offbeat_hats = true;
        let (mut x, _) = t.render(sr);
        let chords: [&[u8]; 4] = [
            &[48, 60, 64, 67],
            &[41, 65, 69, 72],
            &[43, 67, 71, 74],
            &[48, 60, 64, 67],
        ];
        let reps = (secs / 8.0).ceil() as usize;
        let harmony = progression(sr, &chords, 2.0, reps, 440.0);
        for (d, h) in x.iter_mut().zip(&harmony) {
            *d = 0.6 * *d + 0.5 * h;
        }
        AudioBuffer::from_mono(sr, x)
    }

    #[test]
    fn analyze_track_fills_every_field() {
        let a = analyze_track(&song(44_100, 40.0));
        let grid = a.beatgrid.expect("grid");
        assert!((grid.bpm - 124.0).abs() <= 0.1, "{}", grid.bpm);
        let key = a.key.expect("key");
        assert!(
            key.is_compatible(&KeyEstimate {
                tonic: 0,
                mode: KeyMode::Major,
                confidence: 1.0
            }),
            "{key:?}"
        );
        assert!(a.loudness_lufs.is_some_and(|l| l < 0.0 && l > -40.0));
        assert!(a.true_peak_dbtp > -20.0 && a.true_peak_dbtp < 6.0);
        assert_eq!(
            a.peaks.overall.len(),
            (40.0f64 * 44_100.0 / 256.0).ceil() as usize
        );
        assert!((a.duration_secs - 40.0).abs() < 1e-6);
    }

    #[test]
    fn analyze_silence_is_well_defined() {
        let a = analyze_track(&AudioBuffer::from_mono(48_000, vec![0.0; 48_000 * 5]));
        assert_eq!((a.beatgrid, a.key, a.loudness_lufs), (None, None, None));
        assert_eq!(a.true_peak_dbtp, TRUE_PEAK_FLOOR_DBTP);
    }

    /// Release-mode perf sanity check: 5 minutes of stereo 44.1 kHz audio.
    /// Run with `cargo test --release -p ssa-analysis -- --ignored --nocapture`.
    #[test]
    #[ignore = "perf sanity check, run in release"]
    fn perf_five_minutes() {
        let buf = song(44_100, 300.0);
        let start = std::time::Instant::now();
        let a = analyze_track(&buf);
        let elapsed = start.elapsed();
        println!(
            "analyze_track(5 min @ 44.1 kHz stereo): {:.3} s (bpm {:?}, key {:?}, {:?} LUFS)",
            elapsed.as_secs_f64(),
            a.beatgrid.as_ref().map(|g| g.bpm),
            a.key.as_ref().map(KeyEstimate::name),
            a.loudness_lufs
        );
        assert!(a.beatgrid.is_some());
    }
}
