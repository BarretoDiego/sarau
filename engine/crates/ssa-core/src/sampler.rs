//! Pad sampler: fixed voice pool, choke groups, mono retrigger, note repeat.

use std::sync::Arc;

use ssa_dsp::{AudioBuffer, hermite};

use crate::command::{Garbage, PadId, PadMode, PadParams};

/// Fade used when a voice is cut by choke, mono retrigger or stealing (MPC-like, click-free).
const CUT_FADE_MS: f32 = 4.0;

#[derive(Clone, Default)]
struct PadSlot {
    audio: Option<Arc<AudioBuffer>>,
    start: usize,
    end: usize,
    params: PadParams,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stage {
    Idle,
    Attack,
    Sustain,
    Release,
}

#[derive(Clone, Copy, Debug)]
struct Voice {
    stage: Stage,
    pad: PadId,
    pos: f64,
    step: f64,
    end: f64,
    env: f32,
    attack_inc: f32,
    release_dec: f32,
    gain_l: f32,
    gain_r: f32,
    /// Monotonic start order, for stealing the oldest voice.
    serial: u64,
}

impl Voice {
    const IDLE: Self = Self {
        stage: Stage::Idle,
        pad: 0,
        pos: 0.0,
        step: 1.0,
        end: 0.0,
        env: 0.0,
        attack_inc: 1.0,
        release_dec: 1.0,
        gain_l: 0.0,
        gain_r: 0.0,
        serial: 0,
    };

    fn release_over(&mut self, ms: f32, sample_rate: f32) {
        if self.stage != Stage::Idle {
            self.stage = Stage::Release;
            self.release_dec = self.env.max(1e-3) / (ms.max(0.1) * 0.001 * sample_rate);
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct Repeat {
    pad: PadId,
    interval_beats: f64,
    swing: f32,
    velocity: f32,
    /// Frames until the next hit.
    countdown: f64,
    odd: bool,
}

pub(crate) struct Sampler {
    sample_rate: f32,
    pads: Vec<PadSlot>,
    voices: Vec<Voice>,
    serial: u64,
    repeat: Option<Repeat>,
    bpm: f64,
}

impl Sampler {
    pub(crate) fn new(sample_rate: u32, pads: usize, voices: usize) -> Self {
        #[expect(
            clippy::cast_precision_loss,
            reason = "sample rates are far below 2^24"
        )]
        let sample_rate = sample_rate as f32;
        Self {
            sample_rate,
            pads: vec![PadSlot::default(); pads],
            voices: vec![Voice::IDLE; voices],
            serial: 0,
            repeat: None,
            bpm: 120.0,
        }
    }

    pub(crate) fn set_bpm(&mut self, bpm: f64) {
        self.bpm = bpm.clamp(20.0, 400.0);
    }

    pub(crate) fn bpm(&self) -> f64 {
        self.bpm
    }

    pub(crate) fn active_voices(&self) -> usize {
        self.voices
            .iter()
            .filter(|v| v.stage != Stage::Idle)
            .count()
    }

    pub(crate) fn silence(&mut self) {
        self.repeat = None;
        for voice in &mut self.voices {
            voice.stage = Stage::Idle;
        }
    }

    pub(crate) fn load(
        &mut self,
        pad: PadId,
        audio: Arc<AudioBuffer>,
        start: usize,
        end: usize,
        garbage: &mut impl FnMut(Garbage),
    ) {
        let Some(slot) = self.pads.get_mut(pad) else {
            garbage(Garbage::Audio(audio));
            return;
        };
        let end = end.min(audio.frames());
        let start = start.min(end);
        if let Some(old) = slot.audio.replace(audio) {
            garbage(Garbage::Audio(old));
        }
        slot.start = start;
        slot.end = end;
        // Voices still reading the old buffer hold no reference to it: silence them.
        for v in self.voices.iter_mut().filter(|v| v.pad == pad) {
            v.stage = Stage::Idle;
        }
    }

    pub(crate) fn clear(&mut self, pad: PadId, garbage: &mut impl FnMut(Garbage)) {
        if let Some(slot) = self.pads.get_mut(pad)
            && let Some(old) = slot.audio.take()
        {
            garbage(Garbage::Audio(old));
        }
        for v in self.voices.iter_mut().filter(|v| v.pad == pad) {
            v.stage = Stage::Idle;
        }
    }

    pub(crate) fn set_params(&mut self, pad: PadId, params: PadParams) {
        if let Some(slot) = self.pads.get_mut(pad) {
            slot.params = params;
        }
    }

    pub(crate) fn note_on(&mut self, pad: PadId, velocity: f32) {
        let Some(slot) = self.pads.get(pad) else {
            return;
        };
        let Some(audio) = slot.audio.as_ref() else {
            return;
        };
        if slot.end <= slot.start {
            return;
        }
        let params = slot.params;
        let step = f64::from(audio.sample_rate) / f64::from(self.sample_rate)
            * 2f64.powf(f64::from(params.pitch_semitones) / 12.0);
        let (start, end) = (slot.start, slot.end);

        // Choke group and mono: fade out what this hit replaces.
        let sr = self.sample_rate;
        for v in self.voices.iter_mut().filter(|v| v.stage != Stage::Idle) {
            let same_pad = v.pad == pad && params.mono;
            let choked = params.choke_group != 0
                && self
                    .pads
                    .get(v.pad)
                    .is_some_and(|p| p.params.choke_group == params.choke_group)
                && v.pad != pad;
            if same_pad || choked {
                v.release_over(CUT_FADE_MS, sr);
            }
        }

        let index = self.free_voice();
        self.serial += 1;
        let pan = params.pan.clamp(-1.0, 1.0);
        let level = params.gain * velocity.clamp(0.0, 1.0);
        let angle = (pan + 1.0) * std::f32::consts::FRAC_PI_4;
        if let Some(v) = self.voices.get_mut(index) {
            *v = Voice {
                stage: Stage::Attack,
                pad,
                #[expect(clippy::cast_precision_loss, reason = "frame indices fit f64 exactly")]
                pos: start as f64,
                step,
                #[expect(clippy::cast_precision_loss, reason = "frame indices fit f64 exactly")]
                end: end as f64,
                env: 0.0,
                attack_inc: 1.0 / (params.attack_ms.max(0.05) * 0.001 * sr),
                release_dec: 1.0 / (params.release_ms.max(0.1) * 0.001 * sr),
                gain_l: level * angle.cos() * std::f32::consts::SQRT_2,
                gain_r: level * angle.sin() * std::f32::consts::SQRT_2,
                serial: self.serial,
            };
        }
    }

    pub(crate) fn note_off(&mut self, pad: PadId) {
        let gate = self
            .pads
            .get(pad)
            .is_some_and(|p| p.params.mode == PadMode::Gate);
        if gate {
            let sr = self.sample_rate;
            for v in self
                .voices
                .iter_mut()
                .filter(|v| v.pad == pad && v.stage != Stage::Idle)
            {
                let ms = self.pads.get(pad).map_or(40.0, |p| p.params.release_ms);
                v.release_over(ms, sr);
            }
        }
        if self.repeat.is_some_and(|r| r.pad == pad) {
            self.repeat = None;
        }
    }

    pub(crate) fn set_repeat(
        &mut self,
        pad: Option<PadId>,
        interval_beats: f64,
        swing: f32,
        velocity: f32,
    ) {
        self.repeat = pad.filter(|_| interval_beats > 0.0).map(|pad| Repeat {
            pad,
            interval_beats,
            swing: swing.clamp(0.0, 0.5),
            velocity,
            countdown: 0.0,
            odd: false,
        });
    }

    /// Free voice, else the oldest one (hard steal; the pool is sized so this is rare).
    fn free_voice(&self) -> usize {
        if let Some(i) = self.voices.iter().position(|v| v.stage == Stage::Idle) {
            return i;
        }
        // Prefer stealing a voice that is already fading out.
        self.voices
            .iter()
            .enumerate()
            .min_by_key(|(_, v)| (v.stage != Stage::Release, v.serial))
            .map_or(0, |(i, _)| i)
    }

    /// Mixes all voices into `left/right` (adds), running note repeat at sample accuracy.
    pub(crate) fn render(&mut self, left: &mut [f32], right: &mut [f32]) {
        let frames = left.len();
        let mut offset = 0;
        while offset < frames {
            // Run until the next repeat hit (or the end of the block).
            let until = match self.repeat {
                #[expect(
                    clippy::cast_possible_truncation,
                    clippy::cast_sign_loss,
                    reason = "bounded by block length"
                )]
                Some(r) => (r.countdown.ceil().max(0.0) as usize).min(frames - offset),
                None => frames - offset,
            };
            if until == 0 {
                if let Some(mut r) = self.repeat {
                    // Mono retrigger for repeats: never piles up voices.
                    let params = self.pads.get(r.pad).map(|p| p.params);
                    if let (Some(mut p), Some(slot)) = (params, self.pads.get_mut(r.pad)) {
                        p.mono = true;
                        let saved = slot.params;
                        slot.params = p;
                        self.note_on(r.pad, r.velocity);
                        if let Some(slot) = self.pads.get_mut(r.pad) {
                            slot.params = saved;
                        }
                    }
                    let beat_frames = 60.0 / self.bpm * f64::from(self.sample_rate);
                    let base = r.interval_beats * beat_frames;
                    let swing = f64::from(r.swing) * base;
                    r.countdown += if r.odd { base - swing } else { base + swing };
                    r.odd = !r.odd;
                    self.repeat = Some(r);
                }
                continue;
            }
            self.render_voices(
                &mut left[offset..offset + until],
                &mut right[offset..offset + until],
            );
            if let Some(r) = self.repeat.as_mut() {
                #[expect(clippy::cast_precision_loss, reason = "block length")]
                let done = until as f64;
                r.countdown -= done;
            }
            offset += until;
        }
    }

    fn render_voices(&mut self, left: &mut [f32], right: &mut [f32]) {
        for v in &mut self.voices {
            if v.stage == Stage::Idle {
                continue;
            }
            let Some(audio) = self.pads.get(v.pad).and_then(|p| p.audio.as_deref()) else {
                v.stage = Stage::Idle;
                continue;
            };
            for (l, r) in left.iter_mut().zip(right.iter_mut()) {
                match v.stage {
                    Stage::Attack => {
                        v.env += v.attack_inc;
                        if v.env >= 1.0 {
                            v.env = 1.0;
                            v.stage = Stage::Sustain;
                        }
                    }
                    Stage::Release => {
                        v.env -= v.release_dec;
                        if v.env <= 0.0 {
                            v.stage = Stage::Idle;
                            break;
                        }
                    }
                    Stage::Sustain | Stage::Idle => {}
                }
                if v.pos >= v.end {
                    v.stage = Stage::Idle;
                    break;
                }
                #[expect(
                    clippy::cast_possible_truncation,
                    clippy::cast_sign_loss,
                    reason = "pos within region"
                )]
                let i = v.pos as usize;
                #[expect(clippy::cast_possible_truncation, reason = "fraction")]
                let t = (v.pos - v.pos.floor()) as f32;
                let get = |ch: &[f32], k: usize| ch.get(k).copied().unwrap_or(0.0);
                let im1 = i.saturating_sub(1);
                let sl = hermite(
                    get(&audio.left, im1),
                    get(&audio.left, i),
                    get(&audio.left, i + 1),
                    get(&audio.left, i + 2),
                    t,
                );
                let sr = hermite(
                    get(&audio.right, im1),
                    get(&audio.right, i),
                    get(&audio.right, i + 1),
                    get(&audio.right, i + 2),
                    t,
                );
                *l += sl * v.env * v.gain_l;
                *r += sr * v.env * v.gain_r;
                v.pos += v.step;
            }
        }
    }
}
