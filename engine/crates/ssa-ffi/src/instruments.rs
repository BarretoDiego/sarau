//! Procedural instruments prepared on a worker, then played by the existing sampler.

use std::f64::consts::TAU;
use std::sync::Arc;

use ssa_core::{PadMode, PadParams};
use ssa_dsp::AudioBuffer;

pub(crate) const DRUM_START: usize = 128;
/// Drum pieces (pads `DRUM_START..DRUM_START + DRUM_PIECES`).
pub(crate) const DRUM_PIECES: usize = 8;
pub(crate) const MELODIC_START: usize = 144;
/// Melodic voices (pads `MELODIC_START + voice * NOTES_PER_VOICE + note - FIRST_MIDI`).
pub(crate) const MELODIC_VOICES: usize = 6;
pub(crate) const FIRST_MIDI: i32 = 36;
const NOTES_PER_ANCHOR: usize = 16;
const ANCHORS: [i32; 3] = [44, 60, 76];
pub(crate) const NOTES_PER_VOICE: usize = 48;
const SAMPLE_RATE: u32 = 24_000;
pub(crate) const REQUIRED_PADS: usize = MELODIC_START + MELODIC_VOICES * NOTES_PER_VOICE;
/// Library preview: two pads right after the instruments, alternated so a new preview
/// can fade the previous one out instead of cutting it.
pub(crate) const PREVIEW_PAD: usize = REQUIRED_PADS;
pub(crate) const PREVIEW_PADS: usize = 2;
/// Sampler slots the engine always allocates (user pads + instruments + preview).
pub(crate) const ENGINE_PADS: usize = PREVIEW_PAD + PREVIEW_PADS;

#[derive(Debug, Default)]
pub(crate) enum KitState {
    #[default]
    Empty,
    Preparing(Vec<i32>),
    Ready,
}

pub(crate) struct InstrumentPad {
    pub(crate) id: usize,
    pub(crate) audio: Arc<AudioBuffer>,
    pub(crate) params: PadParams,
}

#[derive(Clone, Copy)]
enum Voice {
    Piano,
    Nylon,
    Steel,
    Electric,
    Bass,
    Strings,
}

impl Voice {
    const ALL: [Self; 6] = [
        Self::Piano,
        Self::Nylon,
        Self::Steel,
        Self::Electric,
        Self::Bass,
        Self::Strings,
    ];

    fn sample(self, note: i32) -> Arc<AudioBuffer> {
        let (duration, attack, fade) = match self {
            Self::Piano => (6_000, 0.002, 0.15),
            Self::Nylon => (4_600, 0.003, 0.12),
            Self::Steel => (4_600, 0.002, 0.12),
            Self::Electric => (5_000, 0.004, 0.15),
            Self::Bass => (4_800, 0.004, 0.15),
            Self::Strings => (7_400, 0.06, 0.30),
        };
        let hz = 440.0 * 2.0f64.powf(f64::from(note - 69) / 12.0);
        buffer(duration, fade, |t| {
            let p = TAU * hz * t;
            let rise = 1.0 - (-t / attack).exp();
            let tone = match self {
                Self::Piano => {
                    p.sin() * decay(t, 1.85)
                        + 0.32 * (2.002 * p).sin() * decay(t, 0.64)
                        + 0.19 * (3.008 * p).sin() * decay(t, 0.37)
                        + 0.10 * (4.018 * p).sin() * decay(t, 0.16)
                        + 0.05 * (8.1 * p).sin() * decay(t, 0.022)
                }
                Self::Nylon => {
                    p.sin() * decay(t, 0.93)
                        + 0.45 * (2.0 * p).sin() * decay(t, 0.47)
                        + 0.18 * (3.0 * p).sin() * decay(t, 0.25)
                        + 0.14 * (5.0 * p).sin() * decay(t, 0.12)
                }
                Self::Steel => {
                    p.sin() * decay(t, 1.15)
                        + 0.13 * (1.0035 * p).sin() * decay(t, 0.76)
                        + 0.46 * (2.0 * p).sin() * decay(t, 0.46)
                        + 0.28 * (3.001 * p).sin() * decay(t, 0.36)
                        + 0.20 * (6.0 * p).sin() * decay(t, 0.19)
                        + 0.11 * (9.0 * p).sin() * decay(t, 0.075)
                }
                Self::Electric => {
                    let pickup = p.sin()
                        + 0.28 * (2.0 * p).sin() * decay(t, 1.3)
                        + 0.22 * (3.0 * p).sin() * decay(t, 0.72);
                    (pickup * 1.6).tanh() * decay(t, 1.65)
                }
                Self::Bass => {
                    p.sin() * decay(t, 1.42)
                        + 0.35 * (2.0 * p).sin() * decay(t, 0.68)
                        + 0.18 * (3.0 * p).sin() * decay(t, 0.34)
                        + 0.05 * (5.0 * p).sin() * decay(t, 0.08)
                }
                Self::Strings => {
                    let vibrato = 0.18 * (TAU * 5.2 * t).sin() * (1.0 - decay(t, 0.15));
                    let q = p + vibrato;
                    let bow = 0.94 + 0.06 * (TAU * 1.6 * t).sin();
                    bow * (q.sin()
                        + 0.25 * (2.0 * q).sin()
                        + 0.32 * (3.0 * q).sin()
                        + 0.12 * (4.0 * q).sin()
                        + 0.15 * (5.0 * q).sin()
                        + 0.08 * (7.0 * q).sin())
                }
            };
            rise * tone
        })
    }

    fn params(self, shift: i32) -> PadParams {
        let (gain, release_ms) = match self {
            Self::Piano => (0.54, 100.0),
            Self::Nylon | Self::Steel => (0.52, 75.0),
            Self::Electric => (0.46, 90.0),
            Self::Bass => (0.59, 68.0),
            Self::Strings => (0.45, 170.0),
        };
        #[expect(
            clippy::cast_precision_loss,
            reason = "the shift is at most eight semitones"
        )]
        let pitch_semitones = shift as f32;
        PadParams {
            pitch_semitones,
            gain,
            release_ms,
            attack_ms: 1.2,
            mode: PadMode::Gate,
            ..PadParams::default()
        }
    }
}

#[derive(Clone, Copy)]
enum Drum {
    Kick,
    Snare,
    ClosedHat,
    OpenHat,
    FloorTom,
    RackTom,
    Clap,
    Crash,
}

impl Drum {
    const ALL: [Self; 8] = [
        Self::Kick,
        Self::Snare,
        Self::ClosedHat,
        Self::OpenHat,
        Self::FloorTom,
        Self::RackTom,
        Self::Clap,
        Self::Crash,
    ];

    fn sample(self, seed: u32) -> Arc<AudioBuffer> {
        let duration = match self {
            Self::Kick => 520,
            Self::Snare | Self::Clap => 350,
            Self::ClosedHat => 105,
            Self::OpenHat => 650,
            Self::FloorTom | Self::RackTom => 630,
            Self::Crash => 1_880,
        };
        let mut random = seed;
        let mut low = 0.0;
        buffer(duration, 0.028, |t| {
            random ^= random << 13;
            random ^= random >> 17;
            random ^= random << 5;
            let white = f64::from(random) / f64::from(u32::MAX) * 2.0 - 1.0;
            low += 0.25 * (white - low);
            let high = white - low;
            let metallic = 0.36 * (TAU * 2_129.0 * t).sin()
                + 0.25 * (TAU * 3_579.0 * t).sin()
                + 0.20 * (TAU * 5_570.0 * t).sin()
                + 0.14 * (TAU * 7_711.0 * t).sin();
            match self {
                Self::Kick => {
                    1.2 * sweep(t, 47.0, 106.0, 0.027) * decay(t, 0.13)
                        + 0.16 * high * decay(t, 0.008)
                }
                Self::Snare => {
                    0.42 * sweep(t, 165.0, 44.0, 0.029) * decay(t, 0.079)
                        + 0.18 * (TAU * 326.0 * t).sin() * decay(t, 0.033)
                        + 0.78 * (high + 0.4 * low) * decay(t, 0.081)
                }
                Self::ClosedHat => (0.82 * high + 0.19 * metallic) * decay(t, 0.024),
                Self::OpenHat => (0.75 * high + 0.29 * metallic) * decay(t, 0.16),
                Self::FloorTom | Self::RackTom => {
                    let fundamental = if matches!(self, Self::FloorTom) {
                        96.0
                    } else {
                        151.0
                    };
                    sweep(t, fundamental, 51.0, 0.078) * decay(t, 0.20)
                        + 0.24 * sweep(t, fundamental * 1.59, 27.0, 0.060) * decay(t, 0.075)
                        + 0.09 * high * decay(t, 0.010)
                }
                Self::Clap => {
                    let flams = [0.0, 0.012, 0.023]
                        .into_iter()
                        .filter(|start| t >= *start)
                        .map(|start| decay(t - start, 0.007))
                        .sum::<f64>();
                    (0.52 * flams + 0.37 * decay(t, 0.105)) * (0.84 * high + 0.40 * low)
                }
                Self::Crash => {
                    0.7 * high * decay(t, 0.36) + (0.30 * metallic + 0.15 * low) * decay(t, 0.57)
                }
            }
        })
    }

    fn params(self) -> PadParams {
        let (gain, pan) = match self {
            Self::Kick => (0.86, 0.0),
            Self::Snare | Self::Clap => (0.72, 0.0),
            Self::ClosedHat | Self::OpenHat => (0.54, 0.25),
            Self::FloorTom => (0.76, -0.26),
            Self::RackTom => (0.72, 0.22),
            Self::Crash => (0.48, -0.22),
        };
        PadParams {
            gain,
            pan,
            choke_group: if matches!(self, Self::ClosedHat | Self::OpenHat) {
                // A–H currently do not use a choke group for loaded samples.
                250
            } else {
                0
            },
            attack_ms: 0.6,
            ..PadParams::default()
        }
    }
}

fn decay(t: f64, time_constant: f64) -> f64 {
    (-t / time_constant).exp()
}

fn sweep(t: f64, base_hz: f64, range_hz: f64, time_constant: f64) -> f64 {
    // Integrate the exponential pitch curve so the oscillator stays phase-continuous.
    let turns = base_hz * t + range_hz * time_constant * (1.0 - decay(t, time_constant));
    (TAU * turns).sin()
}

fn buffer(duration_ms: u32, fade: f64, mut signal: impl FnMut(f64) -> f64) -> Arc<AudioBuffer> {
    let frames = SAMPLE_RATE * duration_ms / 1_000;
    let duration = f64::from(duration_ms) / 1_000.0;
    let mut samples = Vec::with_capacity(frames as usize);
    let mut maximum: f32 = 0.0;
    for frame in 0..frames {
        let t = f64::from(frame) / f64::from(SAMPLE_RATE);
        let taper = ((duration - t) / fade).min(1.0);
        #[expect(
            clippy::cast_possible_truncation,
            reason = "the PCM buffer stores f32 samples"
        )]
        let sample = (signal(t) * taper) as f32;
        maximum = maximum.max(sample.abs());
        samples.push(sample);
    }
    let scale = 0.78 / maximum.max(1e-6);
    for sample in &mut samples {
        *sample *= scale;
    }
    Arc::new(AudioBuffer::from_mono(SAMPLE_RATE, samples))
}

/// Synthesised params of drum piece `index` (`0..DRUM_PIECES`: kick, snare, closed hat,
/// open hat, floor tom, rack tom, clap, crash).
pub(crate) fn drum_params(index: usize) -> PadParams {
    Drum::ALL.get(index).copied().unwrap_or(Drum::Kick).params()
}

fn drum_pad(i: usize, drum: Drum) -> InstrumentPad {
    InstrumentPad {
        id: DRUM_START + i,
        audio: drum.sample(0x13a5_0e79u32.rotate_left(u32::try_from(i).unwrap_or(0))),
        params: drum.params(),
    }
}

/// The synthesised pad of drum piece `index`.
pub(crate) fn synth_drum_pad(index: usize) -> Option<InstrumentPad> {
    Drum::ALL.get(index).map(|d| drum_pad(index, *d))
}

fn voice_pads(voice_index: usize, voice: Voice) -> impl Iterator<Item = InstrumentPad> {
    ANCHORS
        .into_iter()
        .enumerate()
        .flat_map(move |(anchor_index, anchor)| {
            let audio = voice.sample(anchor);
            (0..NOTES_PER_ANCHOR).map(move |note| {
                let offset = anchor_index * NOTES_PER_ANCHOR + note;
                let midi = FIRST_MIDI + i32::try_from(offset).unwrap_or_default();
                InstrumentPad {
                    id: MELODIC_START + voice_index * NOTES_PER_VOICE + offset,
                    audio: Arc::clone(&audio),
                    params: voice.params(midi - anchor),
                }
            })
        })
}

/// The synthesised pads of melodic voice `index` (`0..MELODIC_VOICES`).
pub(crate) fn synth_voice_pads(index: usize) -> Vec<InstrumentPad> {
    Voice::ALL
        .get(index)
        .map(|v| voice_pads(index, *v).collect())
        .unwrap_or_default()
}

pub(crate) fn pads() -> impl Iterator<Item = InstrumentPad> {
    let drums = Drum::ALL
        .into_iter()
        .enumerate()
        .map(|(i, drum)| drum_pad(i, drum));
    let melodic = Voice::ALL
        .into_iter()
        .enumerate()
        .flat_map(|(voice_index, voice)| voice_pads(voice_index, voice));
    drums.chain(melodic)
}
