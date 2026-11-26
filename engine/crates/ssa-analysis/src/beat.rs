//! Tempo, beat grid and downbeat detection.
//!
//! Pipeline (constant-tempo music):
//! 1. Onset envelope: log-magnitude spectral flux (~23 ms Hann, ~11.6 ms hop),
//!    rectified above its local mean and lightly smoothed.
//! 2. Coarse tempo: comb over the envelope autocorrelation (4 multiples of the
//!    period, 0.25 BPM steps) inside [`TempoRange`], then a double-time check: if the
//!    off-beats carry at least half the on-beat energy and double tempo is still in
//!    range, the faster tempo wins.
//! 3. Fine tempo: 0.01 BPM search around the coarse value maximising the mean
//!    envelope sampled at fractional beat positions over the whole track (best phase
//!    per tempo). The low band decides between the phase and its half-beat shift, so
//!    beats land on kicks rather than off-beat hats.
//! 4. Refinement: each grid beat is snapped to the sharpest ~1.5 ms energy rise
//!    within ±35 ms, and a robust least-squares line (beat index → time) gives the
//!    final period and phase. This is what reaches ±0.01–0.05 BPM on steady material;
//!    hop-resolution methods alone cannot.
//! 5. Downbeat: the bar phase (4/4) whose beats carry the most low-frequency energy.

use crate::onset::FineOnset;
use crate::stft::{analysis_fft_size, spectral_flux};

/// Tempo search range in BPM. Octave errors are resolved inside this range.
#[derive(Debug, Clone, Copy, PartialEq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct TempoRange {
    /// Slowest accepted tempo.
    pub min_bpm: f64,
    /// Fastest accepted tempo.
    pub max_bpm: f64,
}

impl Default for TempoRange {
    /// 70–180 BPM, the DJ default.
    fn default() -> Self {
        Self {
            min_bpm: 70.0,
            max_bpm: 180.0,
        }
    }
}

impl TempoRange {
    /// Builds a range; the bounds are swapped if given in reverse order.
    #[must_use]
    pub fn new(min_bpm: f64, max_bpm: f64) -> Self {
        if min_bpm <= max_bpm {
            Self { min_bpm, max_bpm }
        } else {
            Self {
                min_bpm: max_bpm,
                max_bpm: min_bpm,
            }
        }
    }

    /// Clamped to 30–300 BPM and at least 1 BPM wide; `None` for non-finite bounds.
    fn sanitized(self) -> Option<Self> {
        if !self.min_bpm.is_finite() || !self.max_bpm.is_finite() {
            return None;
        }
        let r = Self::new(self.min_bpm, self.max_bpm);
        let min = r.min_bpm.clamp(30.0, 299.0);
        let max = r.max_bpm.clamp(min + 1.0, 300.0);
        Some(Self {
            min_bpm: min,
            max_bpm: max,
        })
    }

    fn contains(&self, bpm: f64) -> bool {
        bpm >= self.min_bpm - 1e-9 && bpm <= self.max_bpm + 1e-9
    }
}

/// Constant-tempo beat grid of a track.
#[derive(Debug, Clone, PartialEq)]
#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
pub struct BeatGrid {
    /// Tempo in BPM (±0.1 target on steady electronic music).
    pub bpm: f64,
    /// Time of the first beat of the music, in seconds.
    pub first_beat_secs: f64,
    /// Every beat from `first_beat_secs` to the end of the track, in seconds.
    /// Constant spacing today; the field is a list so flexible grids can fill it later.
    pub beats_secs: Vec<f64>,
    /// Bar starts (4/4 assumed), a subset of `beats_secs`.
    pub downbeats_secs: Vec<f64>,
    /// Confidence in `0..=1`.
    pub confidence: f32,
}

impl BeatGrid {
    /// Beat period in seconds.
    #[must_use]
    pub fn period_secs(&self) -> f64 {
        60.0 / self.bpm
    }
}

/// Detects tempo, beats and downbeats of a constant-tempo track.
///
/// Returns `None` for silence, material shorter than ~3 s or when no periodic
/// pulse is found. Assumes a steady tempo; for music with tempo drift the result is
/// the best constant fit (see the crate docs for limitations).
#[must_use]
pub fn detect_beatgrid(mono: &[f32], sample_rate: u32, range: TempoRange) -> Option<BeatGrid> {
    let range = range.sanitized()?;
    if sample_rate == 0 {
        return None;
    }
    let sr = f64::from(sample_rate);
    let duration = mono.len() as f64 / sr;
    if duration < 3.0 {
        return None;
    }

    let size = analysis_fft_size(sample_rate);
    let hop = size / 2;
    let sf = spectral_flux(mono, sample_rate, size, hop);
    let fr = sf.frame_rate;
    let novelty = smooth(&rectify_above_local_mean(&sf.flux, (0.1 * fr) as usize));
    let mean_novelty =
        novelty.iter().map(|&v| f64::from(v)).sum::<f64>() / novelty.len().max(1) as f64;
    if mean_novelty <= 1e-9 {
        return None;
    }
    let low = smooth(&rectify_above_local_mean(&sf.low_flux, (0.1 * fr) as usize));

    // 1-2. Coarse tempo with octave handling.
    let max_lag = (4.0 * 60.0 * fr / range.min_bpm).ceil() as usize + 2;
    let acf = autocorrelation(&novelty, max_lag);
    let mut coarse = coarse_tempo(&acf, fr, range)?;
    let period = 60.0 * fr / coarse;
    let (phase, on) = best_phase(&novelty, period);
    let off = grid_mean(&novelty, period, phase + period / 2.0);
    if range.contains(coarse * 2.0) && off >= 0.5 * on {
        coarse *= 2.0;
    }

    // 3. Fine tempo + phase on the envelope.
    let (fine_bpm, mut phase) = fine_search(&novelty, fr, coarse, range);
    let period = 60.0 * fr / fine_bpm;
    let low_on = grid_mean(&low, period, phase);
    let low_off = grid_mean(&low, period, phase + period / 2.0);
    if low_off > 1.5 * low_on + 1e-6 {
        phase = (phase + period / 2.0) % period;
    }

    // 4. Snap beats to attacks and fit a line.
    let fine = FineOnset::compute(mono, sample_rate);
    // Envelope frames lead the attack by up to half a window: start the fit there.
    let mut t0 = phase / fr + size as f64 / (4.0 * sr);
    let mut p = 60.0 / fine_bpm;
    let mut inlier_frac = 0.0f64;
    for _ in 0..2 {
        match fit_grid(&fine, sr, duration, t0, p) {
            Some(fit) if (60.0 / fit.period - fine_bpm).abs() < 1.0 => {
                t0 = fit.t0;
                p = fit.period;
                inlier_frac = fit.inlier_frac;
            }
            _ => break,
        }
    }
    let bpm = 60.0 / p;

    // First beat of the music: first grid beat with a clear attack.
    let k_start = ((-t0 - EDGE_TOLERANCE_SECS) / p).ceil() as i64;
    let strengths: Vec<(f64, f32)> = (k_start..)
        .map(|k| t0 + k as f64 * p)
        .take_while(|&t| t < duration)
        .map(|t| (t, attack_strength(&fine, sr, t, p)))
        .collect();
    let mut sorted: Vec<f32> = strengths.iter().map(|&(_, s)| s).collect();
    sorted.sort_by(f32::total_cmp);
    let median = sorted.get(sorted.len() / 2).copied().unwrap_or(0.0);
    let first_beat = strengths
        .iter()
        .find(|&&(_, s)| s >= 0.3 * median && s > 0.0)
        .or(strengths.first())
        .map_or(t0.rem_euclid(p), |&(t, _)| t.max(0.0));
    let beats: Vec<f64> = (0..)
        .map(|k| first_beat + k as f64 * p)
        .take_while(|&t| t < duration)
        .collect();
    if beats.is_empty() {
        return None;
    }

    // 5. Downbeat: bar phase with the most low-band energy.
    let mut bar = [0f64; 4];
    let mut count = [0usize; 4];
    for (i, &t) in beats.iter().enumerate() {
        let f = (t * fr).round() as usize;
        let lo = f.saturating_sub(1);
        let hi = (f + 4).min(sf.low_mag.len());
        let e = sf
            .low_mag
            .get(lo..hi)
            .map_or(0.0, |s| s.iter().copied().fold(0f32, f32::max));
        bar[i % 4] += f64::from(e);
        count[i % 4] += 1;
    }
    let bar_phase = (0..4)
        .max_by(|&a, &b| {
            (bar[a] / count[a].max(1) as f64).total_cmp(&(bar[b] / count[b].max(1) as f64))
        })
        .unwrap_or(0);
    let downbeats: Vec<f64> = beats.iter().skip(bar_phase).step_by(4).copied().collect();

    // Confidence: pulse salience x share of beats that matched an attack.
    let on_beats = grid_mean(
        &novelty,
        p * fr,
        (t0 * fr).rem_euclid(p * fr) - size as f64 / (4.0 * sr) * fr,
    );
    let salience = (1.0 - mean_novelty / f64::from(on_beats).max(1e-12)).clamp(0.0, 1.0);
    let confidence = (salience * inlier_frac.clamp(0.0, 1.0)).sqrt() as f32;

    Some(BeatGrid {
        bpm,
        first_beat_secs: first_beat,
        beats_secs: beats,
        downbeats_secs: downbeats,
        confidence,
    })
}

/// `max(0, x - mean(x[n-w..=n+w]))`.
fn rectify_above_local_mean(x: &[f32], w: usize) -> Vec<f32> {
    let w = w.max(1);
    let mut prefix = Vec::with_capacity(x.len() + 1);
    prefix.push(0f64);
    let mut acc = 0f64;
    for &v in x {
        acc += f64::from(v);
        prefix.push(acc);
    }
    (0..x.len())
        .map(|n| {
            let lo = n.saturating_sub(w);
            let hi = (n + w + 1).min(x.len());
            let mean = (prefix[hi] - prefix[lo]) / (hi - lo) as f64;
            (f64::from(x[n]) - mean).max(0.0) as f32
        })
        .collect()
}

/// 5-tap Gaussian (sigma = 1 frame).
fn smooth(x: &[f32]) -> Vec<f32> {
    const K: [f32; 5] = [0.054, 0.242, 0.399, 0.242, 0.054];
    (0..x.len())
        .map(|n| {
            let mut acc = 0.0;
            for (j, k) in K.iter().enumerate() {
                if let Some(v) = (n + j).checked_sub(2).and_then(|i| x.get(i)) {
                    acc += v * k;
                }
            }
            acc
        })
        .collect()
}

/// Biased autocorrelation for lags `0..=max_lag`.
fn autocorrelation(x: &[f32], max_lag: usize) -> Vec<f32> {
    (0..=max_lag.min(x.len().saturating_sub(1)))
        .map(|lag| {
            x[..x.len() - lag]
                .iter()
                .zip(&x[lag..])
                .map(|(a, b)| a * b)
                .sum()
        })
        .collect()
}

/// Linear interpolation, 0 outside the signal.
#[inline]
fn interp(x: &[f32], pos: f64) -> f32 {
    if pos < 0.0 {
        return 0.0;
    }
    let i = pos as usize;
    let f = (pos - i as f64) as f32;
    match (x.get(i), x.get(i + 1)) {
        (Some(a), Some(b)) => a + (b - a) * f,
        (Some(a), None) => *a,
        _ => 0.0,
    }
}

fn coarse_tempo(acf: &[f32], fr: f64, range: TempoRange) -> Option<f64> {
    let steps = ((range.max_bpm - range.min_bpm) / 0.25).floor() as usize;
    let mut best: Option<(f64, f32)> = None;
    for i in 0..=steps {
        let bpm = range.min_bpm + i as f64 * 0.25;
        let t = 60.0 * fr / bpm;
        let score: f32 = (1..=4).map(|m| interp(acf, m as f64 * t)).sum();
        if best.is_none_or(|(_, s)| score > s) {
            best = Some((bpm, score));
        }
    }
    best.filter(|&(_, s)| s > 0.0).map(|(b, _)| b)
}

/// Mean of `x` sampled at `phase + k * period` for every k inside the signal.
fn grid_mean(x: &[f32], period: f64, phase: f64) -> f32 {
    let phase = phase.rem_euclid(period);
    let last = x.len().saturating_sub(1) as f64;
    let mut acc = 0f32;
    let mut n = 0usize;
    let mut pos = phase;
    while pos <= last {
        acc += interp(x, pos);
        n += 1;
        pos += period;
    }
    if n == 0 { 0.0 } else { acc / n as f32 }
}

/// Best phase (frames, integer resolution) of a grid with `period` frames.
fn best_phase(x: &[f32], period: f64) -> (f64, f32) {
    let mut best = (0.0, f32::MIN);
    for p in 0..period.ceil() as usize {
        let s = grid_mean(x, period, p as f64);
        if s > best.1 {
            best = (p as f64, s);
        }
    }
    best
}

/// 0.01 BPM search within ±1.5 BPM of `centre`; returns `(bpm, phase_frames)`.
fn fine_search(x: &[f32], fr: f64, centre: f64, range: TempoRange) -> (f64, f64) {
    let lo = (centre - 1.5).max(range.min_bpm);
    let hi = (centre + 1.5).min(range.max_bpm);
    let steps = ((hi - lo) / 0.01).round() as usize;
    let mut best = (centre, 0.0, f32::MIN);
    for i in 0..=steps {
        let bpm = lo + i as f64 * 0.01;
        let (phase, s) = best_phase(x, 60.0 * fr / bpm);
        if s > best.2 {
            best = (bpm, phase, s);
        }
    }
    let (bpm, phase, _) = best;
    let period = 60.0 * fr / bpm;
    // Sub-frame phase.
    let mut refined = (phase, f32::MIN);
    for d in -10..=10 {
        let ph = phase + f64::from(d) * 0.1;
        let s = grid_mean(x, period, ph);
        if s > refined.1 {
            refined = (ph.rem_euclid(period), s);
        }
    }
    (bpm, refined.0)
}

struct GridFit {
    t0: f64,
    period: f64,
    inlier_frac: f64,
}

const SNAP_WINDOW_SECS: f64 = 0.035;
/// A beat fitted slightly before 0 (attack quantised to a block start) still counts.
const EDGE_TOLERANCE_SECS: f64 = 0.02;
/// Minimum energy rise (natural log, ~+3 dB) for a beat to count as an attack.
const MIN_ATTACK_RISE: f32 = 0.7;

/// Snaps each beat of the grid `t0 + k * period` to its attack and fits a robust line.
fn fit_grid(fine: &FineOnset, sr: f64, duration: f64, t0: f64, period: f64) -> Option<GridFit> {
    let window = SNAP_WINDOW_SECS.min(period / 6.0);
    let k_start = ((-t0 - EDGE_TOLERANCE_SECS) / period).ceil() as i64;
    let mut pts: Vec<(f64, f64)> = Vec::new();
    let mut total = 0usize;
    let mut k = k_start;
    loop {
        let t = t0 + k as f64 * period;
        if t >= duration {
            break;
        }
        total += 1;
        let from = ((t - window).max(0.0) * sr) as usize;
        let to = ((t + window) * sr) as usize;
        if let Some((s, r)) = fine
            .strongest_in(from, to)
            .filter(|&(_, r)| r >= MIN_ATTACK_RISE)
        {
            debug_assert!(r >= MIN_ATTACK_RISE);
            pts.push(((k - k_start) as f64, s as f64 / sr));
        }
        k += 1;
    }
    if pts.len() < 8 {
        return None;
    }
    let mut keep = vec![true; pts.len()];
    let mut line = (0.0, 0.0);
    for limit in [f64::INFINITY, 0.015, 0.006] {
        for (kp, pt) in keep.iter_mut().zip(&pts) {
            if *kp && limit.is_finite() {
                *kp = (pt.1 - (line.0 + line.1 * pt.0)).abs() <= limit;
            }
        }
        line = least_squares(pts.iter().zip(&keep).filter(|(_, k)| **k).map(|(p, _)| *p))?;
    }
    let inliers = keep.iter().filter(|k| **k).count();
    if inliers < 8 || inliers * 10 < pts.len() * 3 {
        return None;
    }
    let (a, b) = line;
    if !(b.is_finite() && b > 0.0) {
        return None;
    }
    // a is the time of grid index k_start.
    Some(GridFit {
        t0: a - k_start as f64 * b,
        period: b,
        inlier_frac: inliers as f64 / total.max(1) as f64,
    })
}

/// Ordinary least squares `y = a + b x`; `None` for fewer than 2 distinct x.
fn least_squares(points: impl Iterator<Item = (f64, f64)>) -> Option<(f64, f64)> {
    let (mut n, mut sx, mut sy, mut sxx, mut sxy) = (0f64, 0f64, 0f64, 0f64, 0f64);
    for (x, y) in points {
        n += 1.0;
        sx += x;
        sy += y;
        sxx += x * x;
        sxy += x * y;
    }
    let den = n * sxx - sx * sx;
    if n < 2.0 || den.abs() < 1e-12 {
        return None;
    }
    let b = (n * sxy - sx * sy) / den;
    Some(((sy - b * sx) / n, b))
}

fn attack_strength(fine: &FineOnset, sr: f64, t: f64, period: f64) -> f32 {
    let window = SNAP_WINDOW_SECS.min(period / 6.0);
    let from = ((t - window).max(0.0) * sr) as usize;
    let to = ((t + window) * sr) as usize;
    fine.strongest_in(from, to).map_or(0.0, |(_, r)| r)
}

#[cfg(test)]
mod tests {
    #![expect(clippy::expect_used, reason = "tests")]

    use super::*;
    use crate::testsignals::DrumTrack;

    fn check(track: &DrumTrack, sr: u32) -> BeatGrid {
        let (x, times) = track.render(sr);
        let grid = detect_beatgrid(&x, sr, TempoRange::default()).expect("grid");
        assert!(
            (grid.bpm - track.bpm).abs() <= 0.1,
            "bpm {} vs {} (sr {sr})",
            grid.bpm,
            track.bpm
        );
        assert!(
            (grid.first_beat_secs - times[0]).abs() <= 0.010,
            "first beat {} vs {} (sr {sr})",
            grid.first_beat_secs,
            times[0]
        );
        grid
    }

    #[test]
    fn kick_120_at_44k1() {
        check(&DrumTrack::new(120.0, 60.0), 44_100);
    }

    #[test]
    fn kick_124_at_48k_with_offset() {
        let mut t = DrumTrack::new(124.0, 60.0);
        t.offset = 0.317;
        check(&t, 48_000);
    }

    #[test]
    fn kick_128_at_44k1_with_noise() {
        let mut t = DrumTrack::new(128.0, 60.0);
        t.offset = 0.105;
        t.noise_db = Some(-30.0);
        check(&t, 44_100);
    }

    #[test]
    fn kick_128_at_48k_with_offbeat_hats() {
        let mut t = DrumTrack::new(128.0, 60.0);
        t.offset = 0.2;
        t.offbeat_hats = true;
        check(&t, 48_000);
    }

    #[test]
    fn kick_174_at_48k_is_not_halved() {
        let mut t = DrumTrack::new(174.0, 60.0);
        t.offset = 0.05;
        check(&t, 48_000);
    }

    #[test]
    fn kick_174_at_44k1_with_hats_and_noise() {
        let mut t = DrumTrack::new(174.0, 60.0);
        t.offbeat_hats = true;
        t.noise_db = Some(-36.0);
        check(&t, 44_100);
    }

    #[test]
    fn kick_90_5_at_44k1_with_hats_is_not_doubled() {
        let mut t = DrumTrack::new(90.5, 60.0);
        t.offset = 0.41;
        t.offbeat_hats = true;
        check(&t, 44_100);
    }

    #[test]
    fn kick_90_5_at_48k_with_noise() {
        let mut t = DrumTrack::new(90.5, 60.0);
        t.noise_db = Some(-30.0);
        check(&t, 48_000);
    }

    #[test]
    fn kick_120_at_48k_with_everything() {
        let mut t = DrumTrack::new(120.0, 90.0);
        t.offset = 0.123;
        t.offbeat_hats = true;
        t.noise_db = Some(-30.0);
        check(&t, 48_000);
    }

    #[test]
    fn humanised_timing_keeps_the_average_tempo() {
        let mut t = DrumTrack::new(97.0, 60.0);
        t.offset = 0.3;
        t.jitter_secs = 0.008;
        t.offbeat_hats = true;
        check(&t, 44_100);
    }

    #[test]
    fn beats_cover_the_track_with_constant_spacing() {
        let grid = check(&DrumTrack::new(124.0, 30.0), 44_100);
        assert!((grid.beats_secs.len() as f64 - 30.0 * 124.0 / 60.0).abs() <= 1.0);
        let p = grid.period_secs();
        assert!(
            grid.beats_secs
                .windows(2)
                .all(|w| (w[1] - w[0] - p).abs() < 1e-9)
        );
    }

    #[test]
    fn accented_kick_marks_the_downbeat() {
        let mut t = DrumTrack::new(126.0, 40.0);
        t.offset = 0.25;
        t.accent_downbeat = true;
        let (x, times) = t.render(48_000);
        let grid = detect_beatgrid(&x, 48_000, TempoRange::default()).expect("grid");
        assert!(
            (grid.downbeats_secs[0] - times[0]).abs() < 0.010,
            "{:?}",
            &grid.downbeats_secs[..2]
        );
        assert!(grid.downbeats_secs.len() >= times.len() / 4 - 1);
    }

    #[test]
    fn downbeat_phase_follows_the_accent_not_the_first_beat() {
        let mut t = DrumTrack::new(128.0, 40.0);
        t.accent_downbeat = true;
        let (mut x, times) = t.render(44_100);
        // Silence the first bar's first beat area by shifting: drop the first two beats.
        let cut = (times[2] * 44_100.0) as usize - 100;
        x.drain(..cut);
        let grid = detect_beatgrid(&x, 44_100, TempoRange::default()).expect("grid");
        let expected = times[4] - cut as f64 / 44_100.0;
        assert!(
            (grid.downbeats_secs[0] - expected).abs() < 0.010,
            "{} vs {expected}",
            grid.downbeats_secs[0]
        );
    }

    #[test]
    fn confidence_is_high_on_clean_kicks() {
        let grid = check(&DrumTrack::new(122.0, 30.0), 48_000);
        assert!(grid.confidence > 0.6, "{}", grid.confidence);
    }

    #[test]
    fn silence_has_no_grid() {
        assert!(detect_beatgrid(&vec![0.0; 44_100 * 10], 44_100, TempoRange::default()).is_none());
    }

    #[test]
    fn too_short_has_no_grid() {
        assert!(detect_beatgrid(&[0.1; 1000], 44_100, TempoRange::default()).is_none());
    }

    #[test]
    fn tempo_range_new_orders_bounds() {
        assert_eq!(TempoRange::new(180.0, 70.0), TempoRange::default());
    }
}
