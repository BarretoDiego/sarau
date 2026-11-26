//! One DJ deck: a varispeed/keylock player with cue, hot cues, loops and beat maths.

use std::sync::Arc;

use ssa_dsp::{AudioBuffer, hermite};
use ssa_stretch::KeylockStretcher;

use crate::HOT_CUES;
use crate::command::{BeatInfo, Garbage};

/// Keylock is used for rates in this range; outside it (or while scratching) the deck
/// is a pure varispeed turntable, as on real decks.
const KEYLOCK_MIN_RATE: f64 = 0.5;
const KEYLOCK_MAX_RATE: f64 = 2.0;
/// Platter inertia while scratching (fast: the UI already smooths the finger).
const SCRATCH_INERTIA_MS: f64 = 3.0;
/// Spin-back time after the finger leaves the platter.
const SPINBACK_MS: f64 = 60.0;
/// Longest preroll handed to the stretcher after a jump.
const MAX_PREROLL: usize = 16_384;

pub(crate) struct Deck {
    engine_rate: f64,
    audio: Option<Arc<AudioBuffer>>,
    stretcher: Option<Box<KeylockStretcher>>,
    beat: Option<BeatInfo>,
    /// Source sample rate / engine sample rate.
    src_ratio: f64,
    /// Read head, in source frames.
    pos: f64,
    pub(crate) playing: bool,
    pub(crate) tempo: f64,
    bend: f64,
    scratching: bool,
    /// After a scratch the platter spins back up to tempo instead of jumping to it.
    spinning_back: bool,
    scratch_rate: f64,
    /// Unrendered scratch movement in source frames. Continuous-rate callers use `None`.
    scratch_remaining: Option<f64>,
    /// Instantaneous rate after inertia.
    platter_rate: f64,
    pub(crate) keylock: bool,
    keylock_engaged: bool,
    needs_stretch_reset: bool,
    cue_point: f64,
    cue_preview: bool,
    hot_cues: [Option<f64>; HOT_CUES],
    loop_frames: Option<(f64, f64)>,
    pub(crate) synced_to: Option<usize>,
    /// Octave fold chosen when SYNC engaged (tempo = master bpm / own bpm × fold).
    pub(crate) sync_fold: f64,
    /// Pitch range the SYNC link may use (`None`: unlimited).
    pub(crate) sync_range: Option<f64>,
    pub(crate) ended: bool,
    stretch_in: Vec<f32>,
    stretch_out: Vec<f32>,
}

impl Deck {
    pub(crate) fn new(engine_rate: u32, max_block: usize) -> Self {
        // Worst case input per block: 2.0 × 96k/44.1k ≈ 4.4 × block, plus preroll.
        let in_frames = (max_block * 5).max(MAX_PREROLL);
        Self {
            engine_rate: f64::from(engine_rate),
            audio: None,
            stretcher: None,
            beat: None,
            src_ratio: 1.0,
            pos: 0.0,
            playing: false,
            tempo: 1.0,
            bend: 0.0,
            scratching: false,
            spinning_back: false,
            scratch_rate: 0.0,
            scratch_remaining: None,
            platter_rate: 0.0,
            keylock: false,
            keylock_engaged: false,
            needs_stretch_reset: true,
            cue_point: 0.0,
            cue_preview: false,
            hot_cues: [None; HOT_CUES],
            loop_frames: None,
            synced_to: None,
            sync_fold: 1.0,
            sync_range: None,
            ended: false,
            stretch_in: vec![0.0; in_frames * 2],
            stretch_out: vec![0.0; max_block * 2],
        }
    }

    fn src_rate(&self) -> f64 {
        self.engine_rate * self.src_ratio
    }

    fn len(&self) -> f64 {
        self.audio.as_ref().map_or(0.0, |a| a.frames() as f64)
    }

    pub(crate) fn is_loaded(&self) -> bool {
        self.audio.is_some()
    }

    /// Frames of one beat at the original tempo, if the beatgrid is known.
    fn beat_frames(&self) -> Option<f64> {
        self.beat
            .filter(|b| b.bpm > 0.0)
            .map(|b| 60.0 / b.bpm * self.src_rate())
    }

    fn first_beat_frame(&self) -> f64 {
        self.beat
            .map_or(0.0, |b| b.first_beat_secs * self.src_rate())
    }

    pub(crate) fn original_bpm(&self) -> Option<f64> {
        self.beat.map(|b| b.bpm).filter(|b| *b > 0.0)
    }

    pub(crate) fn effective_bpm(&self) -> Option<f64> {
        self.original_bpm().map(|b| b * self.tempo)
    }

    /// Beat phase in `[0, 1)` at the read head.
    pub(crate) fn beat_phase(&self) -> Option<f64> {
        let bf = self.beat_frames()?;
        Some(((self.pos - self.first_beat_frame()) / bf).rem_euclid(1.0))
    }

    fn quantized(&self, frame: f64, quantize: bool) -> f64 {
        match (quantize, self.beat_frames()) {
            (true, Some(bf)) => {
                let first = self.first_beat_frame();
                (first + ((frame - first) / bf).round() * bf).clamp(0.0, self.len())
            }
            _ => frame,
        }
    }

    fn jump_to(&mut self, frame: f64) {
        self.pos = frame.clamp(0.0, self.len());
        if let Some(remaining) = &mut self.scratch_remaining {
            *remaining = 0.0;
        }
        self.needs_stretch_reset = true;
        self.ended = false;
    }

    pub(crate) fn load(
        &mut self,
        audio: Arc<AudioBuffer>,
        beat: Option<BeatInfo>,
        stretcher: Box<KeylockStretcher>,
        garbage: &mut impl FnMut(Garbage),
    ) {
        if let Some(old) = self.audio.take() {
            garbage(Garbage::Audio(old));
        }
        if let Some(old) = self.stretcher.take() {
            garbage(Garbage::Stretcher(old));
        }
        self.src_ratio = f64::from(audio.sample_rate.max(1)) / self.engine_rate;
        self.audio = Some(audio);
        self.stretcher = Some(stretcher);
        self.beat = beat;
        self.playing = false;
        self.platter_rate = 0.0;
        self.bend = 0.0;
        self.scratching = false;
        self.scratch_remaining = None;
        self.hot_cues = [None; HOT_CUES];
        self.loop_frames = None;
        self.synced_to = None;
        self.cue_point = self.first_beat_frame().max(0.0);
        self.jump_to(self.cue_point);
    }

    pub(crate) fn unload(&mut self, garbage: &mut impl FnMut(Garbage)) {
        if let Some(old) = self.audio.take() {
            garbage(Garbage::Audio(old));
        }
        if let Some(old) = self.stretcher.take() {
            garbage(Garbage::Stretcher(old));
        }
        self.playing = false;
        self.platter_rate = 0.0;
        self.scratch_remaining = None;
        self.beat = None;
        self.loop_frames = None;
        self.synced_to = None;
        self.pos = 0.0;
    }

    pub(crate) fn play(&mut self) {
        if self.is_loaded() {
            self.playing = true;
            self.cue_preview = false;
            if self.ended {
                self.jump_to(0.0);
            }
        }
    }

    pub(crate) fn pause(&mut self) {
        self.playing = false;
        self.cue_preview = false;
    }

    pub(crate) fn silence(&mut self) {
        self.pause();
        self.scratching = false;
        self.scratch_rate = 0.0;
        self.scratch_remaining = None;
        self.spinning_back = false;
        self.platter_rate = 0.0;
        self.bend = 0.0;
        self.needs_stretch_reset = true;
    }

    pub(crate) fn cue_press(&mut self, quantize: bool) {
        if !self.is_loaded() {
            return;
        }
        if self.playing && !self.cue_preview {
            // Playing: back to the cue point and stop (CDJ behaviour).
            self.playing = false;
            self.jump_to(self.cue_point);
        } else {
            // Paused: drop the cue here and preview while held.
            self.cue_point = self.quantized(self.pos, quantize);
            self.jump_to(self.cue_point);
            self.playing = true;
            self.cue_preview = true;
        }
    }

    pub(crate) fn cue_release(&mut self) {
        if self.cue_preview {
            self.cue_preview = false;
            self.playing = false;
            self.jump_to(self.cue_point);
        }
    }

    pub(crate) fn seek_secs(&mut self, secs: f64) {
        self.jump_to(secs * self.src_rate());
    }

    pub(crate) fn set_tempo(&mut self, ratio: f64) {
        self.tempo = ratio.clamp(0.0, 4.0);
        self.synced_to = None;
    }

    /// Tempo set by SYNC: keeps the sync link.
    pub(crate) fn follow_tempo(&mut self, ratio: f64) {
        self.tempo = ratio.clamp(0.0, 4.0);
    }

    pub(crate) fn set_bend(&mut self, bend: f64) {
        self.bend = bend.clamp(-1.0, 1.0);
    }

    pub(crate) fn scratch_start(&mut self) {
        self.scratching = true;
        self.scratch_rate = 0.0;
        self.scratch_remaining = Some(0.0);
    }

    pub(crate) fn scratch(&mut self, rate: f64) {
        self.scratch_rate = rate.clamp(-8.0, 8.0);
        self.scratch_remaining = None;
    }

    pub(crate) fn scratch_move(&mut self, delta_secs: f64, rate: f64) {
        if !self.scratching || !delta_secs.is_finite() || !rate.is_finite() {
            return;
        }
        let len = self.len();
        let remaining = if delta_secs == 0.0 {
            0.0
        } else {
            let requested = self.scratch_remaining.unwrap_or(0.0) + delta_secs * self.src_rate();
            if self.loop_frames.is_some() {
                requested.clamp(-len, len)
            } else {
                requested.clamp(-self.pos, len - self.pos)
            }
        };
        self.scratch_remaining = Some(remaining);
        self.scratch_rate = rate.abs().min(8.0).copysign(remaining);
        if remaining == 0.0 || self.platter_rate * remaining < 0.0 {
            self.platter_rate = 0.0;
        }
    }

    pub(crate) fn scratch_end(&mut self) {
        if self.scratch_remaining.take().is_some() {
            self.platter_rate = 0.0;
        }
        self.scratching = false;
        self.spinning_back = true;
        // Varispeed audio is continuous with the scratch; the stretcher must restart.
        self.needs_stretch_reset = true;
    }

    pub(crate) fn set_hot_cue(&mut self, slot: usize, quantize: bool) {
        if let Some(c) = self.hot_cues.get_mut(slot) {
            *c = Some(self.pos);
            if quantize {
                let q = self.quantized(self.pos, true);
                if let Some(c) = self.hot_cues.get_mut(slot) {
                    *c = Some(q);
                }
            }
        }
    }

    pub(crate) fn jump_hot_cue(&mut self, slot: usize) {
        if let Some(Some(frame)) = self.hot_cues.get(slot).copied() {
            self.jump_to(frame);
            self.play();
        }
    }

    pub(crate) fn clear_hot_cue(&mut self, slot: usize) {
        if let Some(c) = self.hot_cues.get_mut(slot) {
            *c = None;
        }
    }

    /// `fallback_bpm` sizes loops on tracks without a beatgrid.
    pub(crate) fn loop_beats(&mut self, beats: f64, quantize: bool, fallback_bpm: f64) {
        if !self.is_loaded() || beats <= 0.0 {
            return;
        }
        let bf = self
            .beat_frames()
            .unwrap_or(60.0 / fallback_bpm.max(1.0) * self.src_rate());
        let start = if let Some((start, _)) = self.loop_frames {
            start
        } else if quantize && self.beat_frames().is_some() {
            // Loop from the beat we are in, so the loop is always on the grid.
            let first = self.first_beat_frame();
            first + ((self.pos - first) / bf).floor() * bf
        } else {
            self.pos
        };
        let start = start.max(0.0);
        let end = (start + beats * bf).min(self.len());
        if end <= start {
            return;
        }
        self.loop_frames = Some((start, end));
        if self.pos < start || self.pos >= end {
            self.jump_to(start);
        }
    }

    pub(crate) fn loop_exit(&mut self) {
        self.loop_frames = None;
    }

    pub(crate) fn beat_jump(&mut self, beats: f64, fallback_bpm: f64) {
        let bf = self
            .beat_frames()
            .unwrap_or(60.0 / fallback_bpm.max(1.0) * self.src_rate());
        let delta = beats * bf;
        if let Some((start, end)) = self.loop_frames {
            let delta = delta.clamp(-start, self.len() - end);
            self.loop_frames = Some((start + delta, end + delta));
            self.jump_to(self.pos + delta);
        } else {
            self.jump_to(self.pos + delta);
        }
    }

    /// Aligns beat phase with `master_phase` (from the master deck). Tempo is set by the caller.
    pub(crate) fn align_phase(&mut self, master_phase: f64) {
        if let (Some(bf), Some(phase)) = (self.beat_frames(), self.beat_phase()) {
            let mut diff = master_phase - phase;
            if diff > 0.5 {
                diff -= 1.0;
            } else if diff < -0.5 {
                diff += 1.0;
            }
            self.jump_to(self.pos + diff * bf);
        }
    }

    fn wrap_loop(&self, p: f64) -> f64 {
        wrap_loop(self.loop_frames, self.platter_rate, p)
    }

    #[inline]
    fn sample_at(audio: &AudioBuffer, frame: isize) -> (f32, f32) {
        if frame < 0 {
            return (0.0, 0.0);
        }
        #[expect(clippy::cast_sign_loss, reason = "checked non-negative above")]
        let i = frame as usize;
        match (audio.left.get(i), audio.right.get(i)) {
            (Some(l), Some(r)) => (*l, *r),
            _ => (0.0, 0.0),
        }
    }

    fn target_rate(&self) -> f64 {
        if self.scratching {
            self.scratch_rate
        } else if self.playing {
            self.tempo + self.bend
        } else {
            0.0
        }
    }

    /// Audible position of the read head, in seconds (stretcher latency removed).
    pub(crate) fn position_secs(&self) -> f64 {
        let mut p = self.pos;
        if self.keylock_engaged
            && let Some(s) = &self.stretcher
        {
            p -= s.input_latency_frames() as f64
                + s.output_latency_frames() as f64 * self.platter_rate;
        }
        p.max(0.0) / self.src_rate()
    }

    pub(crate) fn duration_secs(&self) -> f64 {
        self.len() / self.src_rate()
    }

    pub(crate) fn rate(&self) -> f64 {
        self.platter_rate
    }

    pub(crate) fn loop_secs(&self) -> Option<(f64, f64)> {
        self.loop_frames
            .map(|(s, e)| (s / self.src_rate(), e / self.src_rate()))
    }

    pub(crate) fn hot_cue_secs(&self, slot: usize) -> Option<f64> {
        self.hot_cues
            .get(slot)
            .copied()
            .flatten()
            .map(|f| f / self.src_rate())
    }

    /// Renders the deck's raw (pre-mixer) audio.
    pub(crate) fn render(&mut self, left: &mut [f32], right: &mut [f32]) {
        let Some(audio) = self.audio.clone() else {
            left.fill(0.0);
            right.fill(0.0);
            return;
        };
        let target = self.target_rate();
        let use_keylock = self.keylock
            && !self.scratching
            && self.stretcher.is_some()
            && (KEYLOCK_MIN_RATE..=KEYLOCK_MAX_RATE).contains(&target)
            && (self.platter_rate - target).abs() < 1e-3;
        if use_keylock {
            self.render_keylock(&audio, target, left, right);
        } else {
            self.keylock_engaged = false;
            self.render_varispeed(&audio, target, left, right);
        }
        // `audio` is a clone of an Arc the deck still holds: dropping it here only
        // decrements the count, it never frees.
        drop(audio);
    }

    fn render_varispeed(
        &mut self,
        audio: &AudioBuffer,
        target: f64,
        left: &mut [f32],
        right: &mut [f32],
    ) {
        if self.scratch_remaining == Some(0.0) || (target == 0.0 && self.platter_rate == 0.0) {
            // A stopped platter is silent; repeating its last sample would emit DC.
            self.platter_rate = 0.0;
            self.needs_stretch_reset = true;
            left.fill(0.0);
            right.fill(0.0);
            return;
        }
        // Start/stop are instant (CDJ feel); inertia only while touching or releasing the platter.
        let inertial = self.scratching || self.spinning_back;
        let inertia_ms = if self.scratching {
            SCRATCH_INERTIA_MS
        } else {
            SPINBACK_MS
        };
        let coef = if inertial {
            1.0 - (-1.0 / (inertia_ms * 0.001 * self.engine_rate)).exp()
        } else {
            1.0
        };
        let len = self.len();
        for (l, r) in left.iter_mut().zip(right.iter_mut()) {
            if self.scratch_remaining == Some(0.0) {
                self.platter_rate = 0.0;
                *l = 0.0;
                *r = 0.0;
                continue;
            }
            self.platter_rate += (target - self.platter_rate) * coef;
            if (target - self.platter_rate).abs() < 1e-6 {
                self.platter_rate = target;
                self.spinning_back = false;
            }
            #[expect(clippy::cast_possible_truncation, reason = "track length fits isize")]
            let i = self.pos.floor() as isize;
            #[expect(clippy::cast_possible_truncation, reason = "fraction in [0,1)")]
            let t = (self.pos - self.pos.floor()) as f32;
            let (a0, b0) = Self::sample_at(audio, i - 1);
            let (a1, b1) = Self::sample_at(audio, i);
            let (a2, b2) = Self::sample_at(audio, i + 1);
            let (a3, b3) = Self::sample_at(audio, i + 2);
            *l = hermite(a0, a1, a2, a3, t);
            *r = hermite(b0, b1, b2, b3, t);
            let mut step = self.platter_rate * self.src_ratio;
            // Control and audio can advance independently. Spend only the distance the finger
            // asked for, even if the renderer runs several blocks before the next gesture event.
            if let Some(remaining) = &mut self.scratch_remaining {
                step = step.abs().min(remaining.abs()).copysign(*remaining);
                *remaining -= step;
            }
            self.pos = self.wrap_loop(self.pos + step);
            if self.pos < 0.0 {
                self.pos = 0.0;
            }
            if self.pos >= len {
                self.pos = len;
                if !self.scratching {
                    self.playing = false;
                    self.ended = true;
                }
            }
            if self.scratch_remaining == Some(0.0) {
                self.platter_rate = 0.0;
            }
        }
        self.needs_stretch_reset = true;
    }

    fn render_keylock(
        &mut self,
        audio: &AudioBuffer,
        rate: f64,
        left: &mut [f32],
        right: &mut [f32],
    ) {
        let frames = left.len();
        let Some(stretcher) = self.stretcher.as_mut() else {
            return;
        };
        if self.needs_stretch_reset || !self.keylock_engaged {
            // Prime with the audio just before the read head so there is no gap.
            let pre = stretcher.input_latency_frames().min(MAX_PREROLL);
            #[expect(clippy::cast_possible_truncation, reason = "track length fits isize")]
            let start = self.pos.floor() as isize - pre as isize;
            for k in 0..pre {
                let (l, r) = Self::sample_at(audio, start + k as isize);
                self.stretch_in[2 * k] = l;
                self.stretch_in[2 * k + 1] = r;
            }
            stretcher.reset_at(&self.stretch_in[..pre * 2], rate * self.src_ratio);
            self.needs_stretch_reset = false;
            self.keylock_engaged = true;
        }
        let n_in = stretcher
            .input_frames_for(frames, rate * self.src_ratio)
            .min(self.stretch_in.len() / 2);
        let (loop_frames, rate_now) = (self.loop_frames, self.platter_rate);
        let mut p = self.pos.floor();
        for k in 0..n_in {
            #[expect(clippy::cast_possible_truncation, reason = "track length fits isize")]
            let (l, r) = Self::sample_at(audio, p as isize);
            self.stretch_in[2 * k] = l;
            self.stretch_in[2 * k + 1] = r;
            p = wrap_loop(loop_frames, rate_now, p + 1.0);
        }
        stretcher.process(
            &self.stretch_in[..n_in * 2],
            &mut self.stretch_out[..frames * 2],
        );
        for (k, (l, r)) in left.iter_mut().zip(right.iter_mut()).enumerate() {
            *l = self.stretch_out[2 * k];
            *r = self.stretch_out[2 * k + 1];
        }
        self.platter_rate = rate;
        self.pos = p;
        if self.pos >= self.len() {
            self.pos = self.len();
            self.playing = false;
            self.ended = true;
        }
    }
}

/// Wraps a read position into the active loop (forwards, or backwards while scratching back).
fn wrap_loop(loop_frames: Option<(f64, f64)>, rate: f64, p: f64) -> f64 {
    match loop_frames {
        Some((s, e)) if e > s => {
            let len = e - s;
            if p >= e {
                s + (p - s).rem_euclid(len)
            } else if p < s && rate < 0.0 && p > s - len {
                e - (s - p).rem_euclid(len)
            } else {
                p
            }
        }
        _ => p,
    }
}
