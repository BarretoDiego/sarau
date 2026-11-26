//! Pure (thread-free) scheduler: pattern onsets → exact sample frames.
//!
//! The caller (the control thread in `ssa-ffi`/`ssa-core` glue) asks for the
//! events of consecutive frame windows and maps each [`ScheduledEvent`] to an
//! engine command (`EngineHandle::send_at(frame, ...)`).
//!
//! Timing model: cycle position is a piecewise-linear function of the frame,
//! `cycle(f) = anchor_cycle + (f - anchor_frame) * cps / sample_rate`, held as
//! exact rationals. An onset at cycle `t` is placed at frame
//! `round(frame(t))` (half up), so the error is at most half a frame no matter
//! how long the session runs. Window `[fb, fe)` owns the onsets whose rounded
//! frame lies in `[fb, fe)`, i.e. cycles in `[cycle(fb - ½), cycle(fe - ½))`;
//! consecutive windows therefore never duplicate or drop an event.

use crate::ast::Pattern;
use crate::fraction::Fraction;
use crate::query::onsets;
use crate::value::{Span, ValueMap};

/// When a new pattern replaces the playing one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Quantize {
    /// At the start of the next requested window.
    Immediate,
    /// At the next cycle boundary.
    Cycle,
    /// At the next multiple of `n` cycles (a bar of `n` cycles).
    Bar(u32),
}

/// An event ready to be sent to the engine.
#[derive(Clone, Debug, PartialEq)]
pub struct ScheduledEvent {
    /// Engine frame of the onset (already shifted by `latency_frames`).
    pub frame: u64,
    /// Length of the event in frames (whole duration).
    pub duration_frames: u64,
    /// Onset in cycles.
    pub cycle: Fraction,
    /// Payload (`s`, `n`, `note`, `gain`, `out`, …).
    pub value: ValueMap,
    /// Source spans that produced it (for live highlighting).
    pub locations: Vec<Span>,
    /// Ids of the nodes that produced it (for highlighting in the node editor).
    pub node_ids: Vec<String>,
}

#[derive(Clone, Debug)]
struct Pending {
    pattern: Pattern,
    /// Cycle at which it takes over; `None` = start of the next window.
    at: Option<Fraction>,
}

/// Maps pattern time to frames and hands out events window by window.
#[derive(Clone, Debug)]
pub struct Scheduler {
    sample_rate: u32,
    latency_frames: u64,
    cps: Fraction,
    anchor_frame: i64,
    anchor_cycle: Fraction,
    pattern: Option<Pattern>,
    pending: Option<Pending>,
    /// End of the last window: (frame, cycle already covered).
    cursor: Option<(u64, Fraction)>,
}

fn cps_fraction(cps: f64) -> Fraction {
    Fraction::from_f64(cps)
        .filter(|c| *c > Fraction::ZERO)
        .unwrap_or(Fraction::new(1, 2))
}

impl Scheduler {
    /// A scheduler at `cps` cycles per second (non-positive or invalid values fall
    /// back to 0.5). `cps` is converted to an exact ratio (e.g. 124 BPM at 4
    /// beats per cycle → `31/60`).
    pub fn new(cps: f64, sample_rate: u32, latency_frames: u64) -> Self {
        Scheduler {
            sample_rate: sample_rate.max(1),
            latency_frames,
            cps: cps_fraction(cps),
            anchor_frame: 0,
            anchor_cycle: Fraction::ZERO,
            pattern: None,
            pending: None,
            cursor: None,
        }
    }

    /// Cycles per second.
    pub fn cps(&self) -> f64 {
        self.cps.to_f64()
    }

    /// Sample rate in Hz.
    pub fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    /// Frames added to every event frame.
    pub fn latency_frames(&self) -> u64 {
        self.latency_frames
    }

    /// The pattern currently playing.
    pub fn pattern(&self) -> Option<&Pattern> {
        self.pattern.as_ref()
    }

    /// Cycle position at the end of the last window (0 before the first one).
    fn cursor_frame(&self) -> u64 {
        self.cursor.map_or(0, |(f, _)| f)
    }

    /// Changes the tempo without a phase jump: the cycle position at the end of
    /// the last window is kept and only the slope changes from there on.
    pub fn set_cps(&mut self, cps: f64) {
        let frame = self.cursor_frame();
        let cycle = self.cycle_at_frame(frame);
        self.anchor_frame = frame as i64;
        self.anchor_cycle = cycle;
        self.cps = cps_fraction(cps);
    }

    /// Anchors cycle zero at `frame` before the first scheduling window.
    pub fn start_clock_at(&mut self, frame: u64) {
        self.anchor_frame = i64::try_from(frame).unwrap_or(i64::MAX);
        self.anchor_cycle = Fraction::ZERO;
        self.cursor = None;
    }

    /// Queues `pattern`; it takes over at the boundary chosen by `swap_at`
    /// (immediately if nothing is playing). Events of the old pattern with an
    /// onset before the boundary are still delivered; none after it.
    pub fn set_pattern(&mut self, pattern: Pattern, swap_at: Quantize) {
        let now = self.cursor.map_or(self.anchor_cycle, |(_, c)| c);
        let at = if self.pattern.is_none() {
            None
        } else {
            match swap_at {
                Quantize::Immediate => None,
                Quantize::Cycle => Some(Fraction::from_int(now.ceil())),
                Quantize::Bar(n) => {
                    let n = Fraction::from_int(i64::from(n.max(1)));
                    Some(Fraction::from_int((now / n).ceil()) * n)
                }
            }
        };
        self.pending = Some(Pending { pattern, at });
    }

    /// Stops playback (no pattern).
    pub fn clear(&mut self) {
        self.pattern = None;
        self.pending = None;
    }

    /// Exact cycle position at frame `frame` (may be fractional: `num/2` = half frames).
    fn cycle_at_half_frames(&self, half_frames: i128) -> Fraction {
        // (half_frames/2 - anchor_frame) * cps / sr
        let delta = Fraction::new(
            i64::try_from(half_frames - 2 * i128::from(self.anchor_frame)).unwrap_or(i64::MAX),
            2,
        );
        self.anchor_cycle + delta * self.cps / Fraction::from_int(i64::from(self.sample_rate))
    }

    /// Exact cycle position at the start of frame `frame`.
    pub fn cycle_at_frame(&self, frame: u64) -> Fraction {
        self.cycle_at_half_frames(2 * i128::from(frame))
    }

    /// Nearest frame (half up) of cycle position `cycle`, before latency.
    pub fn frame_at_cycle(&self, cycle: Fraction) -> i128 {
        let frames = (cycle - self.anchor_cycle) * Fraction::from_int(i64::from(self.sample_rate))
            / self.cps;
        frames.round() + i128::from(self.anchor_frame)
    }

    /// Events whose onset falls in frames `[frame_begin, frame_end)`, sorted by frame.
    ///
    /// When `frame_begin` equals the previous call's `frame_end` the cycle range
    /// continues exactly where the last one stopped; otherwise it is treated as a seek.
    pub fn events_between(&mut self, frame_begin: u64, frame_end: u64) -> Vec<ScheduledEvent> {
        if frame_end <= frame_begin {
            return Vec::new();
        }
        let start = match self.cursor {
            Some((f, c)) if f == frame_begin => c,
            _ => self.cycle_at_half_frames(2 * i128::from(frame_begin) - 1),
        };
        let end = self
            .cycle_at_half_frames(2 * i128::from(frame_end) - 1)
            .max(start);
        let mut out = Vec::new();
        let mut from = start;
        loop {
            let swap_at = self.pending.as_ref().map(|p| p.at.unwrap_or(from));
            match swap_at {
                Some(at) if at <= from => {
                    if let Some(p) = self.pending.take() {
                        self.pattern = Some(p.pattern);
                    }
                }
                Some(at) if at < end => {
                    self.collect(from, at, frame_begin, &mut out);
                    from = at;
                }
                _ => {
                    self.collect(from, end, frame_begin, &mut out);
                    break;
                }
            }
        }
        self.cursor = Some((frame_end, end));
        out.sort_by(|a, b| a.frame.cmp(&b.frame).then_with(|| a.cycle.cmp(&b.cycle)));
        out
    }

    fn collect(
        &self,
        from: Fraction,
        to: Fraction,
        frame_floor: u64,
        out: &mut Vec<ScheduledEvent>,
    ) {
        let Some(pattern) = &self.pattern else {
            return;
        };
        if from >= to {
            return;
        }
        for hap in onsets(pattern, from, to) {
            let Some(whole) = hap.whole else { continue };
            let begin = self.frame_at_cycle(whole.begin);
            let end = self.frame_at_cycle(whole.end);
            let frame = u64::try_from(begin.max(i128::from(frame_floor))).unwrap_or(frame_floor);
            out.push(ScheduledEvent {
                frame: frame + self.latency_frames,
                duration_frames: u64::try_from(end - begin).unwrap_or(0),
                cycle: whole.begin,
                value: hap.value,
                locations: hap.locations,
                node_ids: hap.node_ids,
            });
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::float_cmp)]
    use super::*;
    use crate::ast::Pattern;
    use crate::mini::parse_mini;
    use crate::value::Scalar;

    fn mini(s: &str) -> Pattern {
        parse_mini(s).unwrap()
    }

    fn names(evs: &[ScheduledEvent]) -> Vec<(u64, String)> {
        evs.iter()
            .map(|e| {
                (
                    e.frame,
                    e.value
                        .get("value")
                        .map(Scalar::to_string)
                        .unwrap_or_default(),
                )
            })
            .collect()
    }

    /// Tiny deterministic PRNG for window sizes.
    struct XorShift(u64);
    impl XorShift {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }
    }

    #[test]
    fn maps_cycles_to_frames() {
        // 1 cycle per second at 48 kHz: "bd sd" → frames 0 and 24000.
        let mut s = Scheduler::new(1.0, 48_000, 0);
        s.set_pattern(mini("bd sd"), Quantize::Cycle);
        let evs = s.events_between(0, 96_000);
        assert_eq!(
            names(&evs),
            vec![
                (0, "bd".into()),
                (24_000, "sd".into()),
                (48_000, "bd".into()),
                (72_000, "sd".into())
            ]
        );
        assert!(evs.iter().all(|e| e.duration_frames == 24_000));
    }

    #[test]
    fn latency_shifts_frames() {
        let mut s = Scheduler::new(1.0, 48_000, 256);
        s.set_pattern(mini("bd"), Quantize::Immediate);
        let evs = s.events_between(0, 48_000);
        assert_eq!(evs.len(), 1);
        assert_eq!(evs[0].frame, 256);
    }

    #[test]
    fn random_windows_equal_one_big_window() {
        let pat = mini("bd*2 [~ sd] <hh*3 [hh hh?]> cp(3,8,1)").fast(1.37);
        let total = 48_000 * 60;
        let mut big = Scheduler::new(0.55, 48_000, 0);
        big.set_pattern(pat.clone(), Quantize::Immediate);
        let expected = big.events_between(0, total);
        assert!(expected.len() > 200);

        let mut small = Scheduler::new(0.55, 48_000, 0);
        small.set_pattern(pat, Quantize::Immediate);
        let mut rng = XorShift(0x5EED);
        let mut got = Vec::new();
        let mut f = 0u64;
        let mut windows = 0;
        while f < total {
            let size = 1 + rng.next() % 500;
            let e = (f + size).min(total);
            got.extend(small.events_between(f, e));
            f = e;
            windows += 1;
        }
        assert!(windows >= 10_000, "{windows} windows");
        assert_eq!(got, expected);
    }

    #[test]
    fn jitter_is_below_half_a_frame_for_ten_minutes_at_124_bpm() {
        let sr = 48_000u32;
        let cps = 124.0 / 60.0 / 4.0; // 4 beats per cycle
        let mut s = Scheduler::new(cps, sr, 0);
        s.set_pattern(mini("bd*2 [~ sd] hh*4 <cp [cp cp]>"), Quantize::Immediate);
        let total = u64::from(sr) * 600;
        let mut f = 0;
        let mut count = 0usize;
        let mut max_err = 0.0f64;
        while f < total {
            let e = (f + 512).min(total);
            for ev in s.events_between(f, e) {
                let theoretical = ev.cycle.to_f64() / cps * f64::from(sr);
                let err = (ev.frame as f64 - theoretical).abs();
                max_err = max_err.max(err);
                assert!(ev.frame >= f && ev.frame < e);
                count += 1;
            }
            f = e;
        }
        // 600 s * 31/60 cycles/s = 310 cycles, ~ (2 + 1 + 4 + 1.5) events per cycle.
        assert!(count > 2_500, "{count}");
        assert!(max_err <= 0.5 + 1e-6, "max error {max_err} frames");
        // 0.5 frame at 48 kHz ≈ 0.0104 ms, far below the 1 ms budget.
        assert!(max_err / f64::from(sr) * 1000.0 < 1.0);
    }

    #[test]
    fn pattern_swap_waits_for_next_cycle() {
        let mut s = Scheduler::new(1.0, 1_000, 0);
        s.set_pattern(mini("a a a a"), Quantize::Cycle);
        let first = s.events_between(0, 1_100); // up to cycle 1.1
        s.set_pattern(mini("b b"), Quantize::Cycle); // takes over at cycle 2
        let rest = s.events_between(1_100, 3_000);
        let all: Vec<_> = names(&first).into_iter().chain(names(&rest)).collect();
        assert_eq!(
            all,
            vec![
                (0, "a".into()),
                (250, "a".into()),
                (500, "a".into()),
                (750, "a".into()),
                (1_000, "a".into()),
                (1_250, "a".into()),
                (1_500, "a".into()),
                (1_750, "a".into()),
                (2_000, "b".into()),
                (2_500, "b".into()),
            ]
        );
    }

    #[test]
    fn pattern_swap_on_bar() {
        let mut s = Scheduler::new(1.0, 1_000, 0);
        s.set_pattern(mini("a"), Quantize::Cycle);
        s.events_between(0, 500);
        s.set_pattern(mini("b"), Quantize::Bar(4));
        let evs = s.events_between(500, 6_000);
        assert_eq!(
            names(&evs),
            vec![
                (1_000, "a".into()),
                (2_000, "a".into()),
                (3_000, "a".into()),
                (4_000, "b".into()),
                (5_000, "b".into()),
            ]
        );
    }

    #[test]
    fn set_cps_keeps_phase() {
        let mut s = Scheduler::new(1.0, 1_000, 0);
        s.set_pattern(mini("a a"), Quantize::Cycle);
        let before = s.events_between(0, 1_250); // cycle 1.25 at frame 1250
        s.set_cps(2.0);
        assert_eq!(s.cycle_at_frame(1_250), Fraction::new(5, 4));
        let after = s.events_between(1_250, 2_000);
        // Next onsets: cycle 1.5 → 1250 + 0.25 cycles * 500 frames = 1375; cycle 2 → 1625; 2.5 → 1875.
        assert_eq!(
            names(&before)
                .into_iter()
                .chain(names(&after))
                .map(|(f, _)| f)
                .collect::<Vec<_>>(),
            vec![0, 500, 1_000, 1_375, 1_625, 1_875]
        );
    }

    #[test]
    fn seek_restarts_from_requested_frame() {
        let mut s = Scheduler::new(1.0, 1_000, 0);
        s.set_pattern(mini("a b"), Quantize::Cycle);
        s.events_between(0, 100);
        let evs = s.events_between(10_000, 10_600);
        assert_eq!(
            names(&evs),
            vec![(10_000, "a".into()), (10_500, "b".into())]
        );
    }
}
