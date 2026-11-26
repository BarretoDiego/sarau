//! JSON command encoding (`ssa_engine_command_json`), parsed on the control thread only.
//!
//! Each command is one JSON object with a camelCase `type` and camelCase fields, e.g.
//! `{"type":"setTempo","deck":0,"ratio":1.02}`. The table lives in the crate README
//! (and in `app/modules/sarau-engine/src/commands.ts`, which must stay in sync).

use serde::Deserialize;
use ssa_core::{Command, PadMode, PadParams, XfaderAssign};
use ssa_dsp::{CrossfaderCurve, EqBand, EqBandKind, EqPreset};
use ssa_io::CueRouting;

use crate::error::{FfiError, FfiResult, SSA_ERR_INVALID_JSON};
use crate::zones::{InstrumentVoice, Zone, ZoneLoopMode};

/// Most zones one `loadInstrumentZones` accepts.
const MAX_ZONES: usize = 4_096;

/// Crossfader side as written in JSON.
#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum JsonAssign {
    A,
    B,
    Thru,
}

/// Crossfader curve as written in JSON.
#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum JsonCurve {
    Smooth,
    Linear,
    Scratch,
}

/// Output routing as written in JSON (same names as the app's `CueRouting`).
#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum JsonRouting {
    MasterOnly,
    SplitMono,
    FourChannel,
}

impl From<JsonRouting> for CueRouting {
    fn from(r: JsonRouting) -> Self {
        match r {
            JsonRouting::MasterOnly => Self::MasterOnly,
            JsonRouting::SplitMono => Self::SplitMono,
            JsonRouting::FourChannel => Self::FourChannel,
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum JsonBandKind {
    Peak,
    LowShelf,
    HighShelf,
    LowPass,
    HighPass,
}

fn default_true() -> bool {
    true
}

fn default_q() -> f32 {
    std::f32::consts::FRAC_1_SQRT_2
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct JsonBand {
    kind: JsonBandKind,
    freq_hz: f32,
    #[serde(default)]
    gain_db: f32,
    #[serde(default = "default_q")]
    q: f32,
    #[serde(default = "default_true")]
    enabled: bool,
}

/// Listening EQ preset (master or headphones), e.g. an AutoEq profile.
#[derive(Debug, Clone, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct JsonEqPreset {
    #[serde(default)]
    preamp_db: f32,
    #[serde(default)]
    bands: Vec<JsonBand>,
}

impl JsonEqPreset {
    fn to_preset(&self) -> FfiResult<EqPreset> {
        let mut bands = Vec::with_capacity(self.bands.len());
        for b in &self.bands {
            if !(b.freq_hz.is_finite() && b.freq_hz > 0.0 && b.gain_db.is_finite() && b.q > 0.0) {
                return Err(FfiError::invalid(
                    "EQ band needs freqHz > 0, finite gainDb, q > 0",
                ));
            }
            bands.push(EqBand {
                kind: match b.kind {
                    JsonBandKind::Peak => EqBandKind::Peak,
                    JsonBandKind::LowShelf => EqBandKind::LowShelf,
                    JsonBandKind::HighShelf => EqBandKind::HighShelf,
                    JsonBandKind::LowPass => EqBandKind::LowPass,
                    JsonBandKind::HighPass => EqBandKind::HighPass,
                },
                freq_hz: b.freq_hz,
                gain_db: b.gain_db,
                q: b.q,
                enabled: b.enabled,
            });
        }
        finite32(self.preamp_db, "preampDb")?;
        Ok(EqPreset::from_bands(self.preamp_db, &bands))
    }
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum JsonPadMode {
    OneShot,
    Gate,
}

/// Pad sound parameters; omitted fields take `PadParams::default()`.
#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct JsonPadParams {
    gain: Option<f32>,
    pitch_semitones: Option<f32>,
    pan: Option<f32>,
    choke_group: Option<u8>,
    mode: Option<JsonPadMode>,
    mono: Option<bool>,
    attack_ms: Option<f32>,
    release_ms: Option<f32>,
}

impl JsonPadParams {
    fn to_params(self) -> FfiResult<PadParams> {
        let d = PadParams::default();
        let p = PadParams {
            gain: self.gain.unwrap_or(d.gain),
            pitch_semitones: self.pitch_semitones.unwrap_or(d.pitch_semitones),
            pan: self.pan.unwrap_or(d.pan),
            choke_group: self.choke_group.unwrap_or(d.choke_group),
            mode: match self.mode {
                Some(JsonPadMode::Gate) => PadMode::Gate,
                Some(JsonPadMode::OneShot) => PadMode::OneShot,
                None => d.mode,
            },
            mono: self.mono.unwrap_or(d.mono),
            attack_ms: self.attack_ms.unwrap_or(d.attack_ms),
            release_ms: self.release_ms.unwrap_or(d.release_ms),
            bus: d.bus,
        };
        for (v, n) in [
            (p.gain, "gain"),
            (p.pitch_semitones, "pitchSemitones"),
            (p.pan, "pan"),
            (p.attack_ms, "attackMs"),
            (p.release_ms, "releaseMs"),
        ] {
            finite32(v, n)?;
        }
        Ok(p)
    }
}

/// One sample zone of `loadInstrumentZones` (`docs/instrument-zones.md` §2). Other fields
/// the server sends with a zone (`itemId`, `sha256`, …) are ignored, so the app may spread
/// the server's zone and add `path`.
#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct JsonZone {
    path: String,
    lokey: i64,
    hikey: i64,
    root_key: i64,
    #[serde(default = "default_lovel")]
    lovel: i64,
    #[serde(default = "default_hivel")]
    hivel: i64,
    #[serde(default)]
    tune_cents: f32,
    #[serde(default)]
    gain_db: f32,
    /// Drum piece (`kick`, `snare`, `closedHat`, `openHat`, `floorTom`, `rackTom`, `clap`,
    /// `crash`; `ride`/`other` have no pad). `null` = use the GM note map.
    #[serde(default)]
    piece: Option<String>,
    /// `no_loop | one_shot | loop_continuous | loop_sustain`.
    #[serde(default)]
    loop_mode: Option<String>,
    /// Loop `[loopStart, loopEnd)` in sample frames.
    #[serde(default)]
    loop_start: Option<f64>,
    #[serde(default)]
    loop_end: Option<f64>,
    #[serde(default)]
    seq_position: Option<i64>,
    #[serde(default)]
    seq_length: Option<i64>,
    #[serde(default)]
    rand_lo: Option<f32>,
    #[serde(default)]
    rand_hi: Option<f32>,
}

/// App drum pieces in pad order (`docs/instrument-zones.md` §2).
const DRUM_PIECES: [&str; 8] = [
    "kick",
    "snare",
    "closedHat",
    "openHat",
    "floorTom",
    "rackTom",
    "clap",
    "crash",
];

#[expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "checked finite and non-negative, saturating"
)]
fn frame_index(v: Option<f64>) -> Option<usize> {
    v.filter(|v| v.is_finite() && *v >= 0.0).map(|v| v as usize)
}

fn default_lovel() -> i64 {
    1
}
fn default_hivel() -> i64 {
    127
}

impl JsonZone {
    fn to_zone(&self, index: usize) -> FfiResult<Zone> {
        let midi = |v: i64, name: &str| {
            u8::try_from(v)
                .ok()
                .filter(|v| *v <= 127)
                .ok_or_else(|| FfiError::invalid(format!("zone {index}: {name} must be 0..127")))
        };
        let (lokey, hikey) = (midi(self.lokey, "lokey")?, midi(self.hikey, "hikey")?);
        let (lovel, hivel) = (midi(self.lovel, "lovel")?, midi(self.hivel, "hivel")?);
        if lokey > hikey || lovel > hivel {
            return Err(FfiError::invalid(format!(
                "zone {index}: lokey/lovel must not exceed hikey/hivel"
            )));
        }
        if self.path.is_empty() {
            return Err(FfiError::invalid(format!("zone {index}: empty path")));
        }
        let loop_mode = match self.loop_mode.as_deref() {
            Some("one_shot") => ZoneLoopMode::OneShot,
            Some("loop_continuous") => ZoneLoopMode::Continuous,
            Some("loop_sustain") => ZoneLoopMode::Sustain,
            Some("no_loop") | None => ZoneLoopMode::NoLoop,
            Some(other) => {
                return Err(FfiError::invalid(format!(
                    "zone {index}: unknown loopMode {other:?}"
                )));
            }
        };
        let loop_frames = match (frame_index(self.loop_start), frame_index(self.loop_end)) {
            (Some(a), Some(b)) if b > a => Some((a, b)),
            _ => None,
        };
        let seq = |v: Option<i64>| v.and_then(|v| u32::try_from(v).ok()).unwrap_or(1).max(1);
        let rand = |v: Option<f32>, d: f32| v.filter(|v| v.is_finite()).unwrap_or(d);
        Ok(Zone {
            piece: self
                .piece
                .as_deref()
                .map(|p| DRUM_PIECES.iter().position(|n| *n == p)),
            loop_mode,
            loop_frames,
            seq_position: seq(self.seq_position),
            seq_length: seq(self.seq_length),
            rand_lo: rand(self.rand_lo, 0.0),
            rand_hi: rand(self.rand_hi, 1.0),
            path: self.path.clone().into(),
            lokey,
            hikey,
            root_key: midi(self.root_key, "rootKey")?,
            lovel,
            hivel,
            tune_cents: finite32(self.tune_cents, "tuneCents")?.clamp(-4_800.0, 4_800.0),
            gain_db: finite32(self.gain_db, "gainDb")?.clamp(-96.0, 24.0),
        })
    }
}

/// Every command accepted by `ssa_engine_command_json`.
#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum JsonCommand {
    // Decks
    Play {
        deck: usize,
    },
    Pause {
        deck: usize,
    },
    /// CDJ cue as one tap (press + release): playing → back to the cue point and stop;
    /// paused → set the cue point here.
    Cue {
        deck: usize,
    },
    CuePress {
        deck: usize,
    },
    CueRelease {
        deck: usize,
    },
    Seek {
        deck: usize,
        secs: f64,
    },
    SetTempo {
        deck: usize,
        ratio: f64,
    },
    SetKeylock {
        deck: usize,
        on: bool,
    },
    Jog {
        deck: usize,
        bend: f64,
    },
    ScratchStart {
        deck: usize,
    },
    Scratch {
        deck: usize,
        rate: f64,
    },
    ScratchMove {
        deck: usize,
        delta_secs: f64,
    },
    ScratchEnd {
        deck: usize,
    },
    SetHotCue {
        deck: usize,
        slot: usize,
    },
    JumpHotCue {
        deck: usize,
        slot: usize,
    },
    ClearHotCue {
        deck: usize,
        slot: usize,
    },
    LoopBeats {
        deck: usize,
        beats: f64,
    },
    LoopExit {
        deck: usize,
    },
    BeatJump {
        deck: usize,
        beats: f64,
    },
    /// `master` omitted: the other deck that is playing (else loaded) is followed.
    /// `maxRange` (fraction, e.g. 0.08): refuse a sync that would need more pitch than that.
    Sync {
        deck: usize,
        master: Option<usize>,
        #[serde(default)]
        max_range: Option<f64>,
    },
    UnloadDeck {
        deck: usize,
    },
    LoadDeckFile {
        deck: usize,
        path: String,
        #[serde(default)]
        bpm: f64,
        #[serde(default)]
        first_beat_secs: f64,
    },
    // Mixer
    /// Either `gain` (linear) or `db`.
    SetTrim {
        deck: usize,
        gain: Option<f32>,
        db: Option<f32>,
    },
    SetEq {
        deck: usize,
        low: f32,
        mid: f32,
        high: f32,
    },
    SetFilter {
        deck: usize,
        value: f32,
    },
    SetFader {
        deck: usize,
        value: f32,
    },
    SetPfl {
        deck: usize,
        on: bool,
    },
    SetXfaderAssign {
        deck: usize,
        assign: JsonAssign,
    },
    SetCrossfader {
        value: f32,
    },
    SetCrossfaderCurve {
        curve: JsonCurve,
    },
    SetCueMix {
        value: f32,
    },
    SetCueVolume {
        value: f32,
    },
    SetMasterVolume {
        value: f32,
    },
    SetPadsVolume {
        value: f32,
    },
    SetMasterEq {
        preset: JsonEqPreset,
    },
    SetCueEq {
        preset: JsonEqPreset,
    },
    SetQuantize {
        on: bool,
    },
    /// Restarts the output with a new routing when it is running.
    SetCueRouting {
        routing: JsonRouting,
    },
    // Pads (`pad` = bank * 16 + index)
    LoadPadFile {
        pad: usize,
        path: String,
        #[serde(default = "neg_one")]
        start_secs: f64,
        #[serde(default = "neg_one")]
        end_secs: f64,
    },
    /// Prepares the built-in drum and pitched sample banks asynchronously.
    PrepareInstruments,
    /// Replaces a synthesised instrument voice with sampled zones (decoded in background).
    LoadInstrumentZones {
        voice: InstrumentVoice,
        zones: Vec<JsonZone>,
    },
    /// Puts the synthesised sound of a voice back.
    ResetInstrumentVoice {
        voice: InstrumentVoice,
    },
    /// Library preview on master and headphones; a new preview cuts the previous one.
    PreviewPlay {
        path: String,
        #[serde(default)]
        start_secs: f64,
        #[serde(default = "default_preview_secs")]
        max_secs: f64,
    },
    PreviewStop,
    // Recording
    /// Records the post-limiter master to `path` (24-bit WAV at the engine rate).
    RecordStart {
        path: String,
        #[serde(default)]
        format: crate::recording::RecordFormat,
    },
    /// Stops the recording; `reason` is echoed in `recordStopped` (`"background"` when the
    /// native module stops it because the app left the foreground).
    RecordStop {
        #[serde(default)]
        reason: crate::recording::StopReason,
    },
    ClearPad {
        pad: usize,
    },
    SetPadParams {
        pad: usize,
        #[serde(default)]
        params: JsonPadParams,
    },
    /// `velocity` in `0..1`.
    PadOn {
        pad: usize,
        velocity: f32,
    },
    PadOff {
        pad: usize,
    },
    /// `pad: null` stops note repeat.
    NoteRepeat {
        pad: Option<usize>,
        #[serde(default = "quarter")]
        interval_beats: f64,
        #[serde(default)]
        swing: f32,
        #[serde(default = "default_velocity")]
        velocity: f32,
    },
    SetBpm {
        bpm: f64,
    },
    /// Cancels deck/sample playback and scheduled starts without unloading anything.
    Silence,
    // Live coding (`ssa-pattern`)
    /// `ast` is a pattern document `{"schema":1,"root":…}`.
    PatternSchedule {
        slot: u32,
        ast: serde_json::Value,
        #[serde(default = "default_quantize")]
        quantize: JsonQuantize,
        /// Start an idle slot at cycle zero in its first scheduling window.
        #[serde(default)]
        restart: bool,
    },
    PatternStop {
        slot: u32,
    },
    PatternStopAll,
    /// Sound name (or `name:n`) → pad index `0..16` within `bank`.
    PatternSetSoundMap {
        bank: u32,
        map: std::collections::HashMap<String, usize>,
    },
    /// Also sets the engine BPM (`bpm = cps * 240`, 4 beats per cycle).
    PatternSetCps {
        cps: f64,
    },
}

/// When a scheduled pattern takes over.
#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum JsonQuantize {
    Now,
    Cycle,
    Bar,
}

fn default_quantize() -> JsonQuantize {
    JsonQuantize::Cycle
}

fn default_preview_secs() -> f64 {
    crate::preview::DEFAULT_PREVIEW_SECS
}

fn neg_one() -> f64 {
    -1.0
}
fn quarter() -> f64 {
    0.25
}
fn default_velocity() -> f32 {
    0.8
}

/// What the dispatcher must do with a parsed command.
#[derive(Debug)]
pub(crate) enum Action {
    /// Engine commands, sent in order (at the same frame when scheduled).
    Send(Vec<Command>),
    /// `scratchMove`: needs the per-deck clock of the dispatcher.
    ScratchMove {
        deck: usize,
        delta_secs: f64,
    },
    /// `sync`: resolves the master (when omitted) and checks the pitch range against the
    /// current snapshot, so a refusal reaches the caller as an error.
    Sync {
        deck: usize,
        master: Option<usize>,
        max_range: Option<f64>,
    },
    /// Output routing change (control level, not an engine command).
    Routing(CueRouting),
    LoadDeckFile {
        deck: usize,
        path: String,
        bpm: f64,
        first_beat_secs: f64,
    },
    LoadPadFile {
        pad: usize,
        path: String,
        start_secs: f64,
        end_secs: f64,
    },
    PrepareInstruments,
    LoadInstrumentZones {
        voice: InstrumentVoice,
        zones: Vec<Zone>,
    },
    ResetInstrumentVoice(InstrumentVoice),
    PreviewPlay {
        path: String,
        start_secs: f64,
        max_secs: f64,
    },
    PreviewStop,
    RecordStart {
        path: String,
        format: crate::recording::RecordFormat,
    },
    RecordStop(crate::recording::StopReason),
    /// Engine BPM; the pattern clock follows (`cps = bpm / 240`).
    Bpm(f64),
    PatternSchedule {
        slot: u32,
        pattern: ssa_pattern::Pattern,
        quantize: ssa_pattern::Quantize,
        restart: bool,
    },
    PatternStop(u32),
    PatternStopAll,
    Silence,
    PatternSoundMap(u32, std::collections::HashMap<String, usize>),
    /// Pattern clock in cycles per second; the engine BPM follows.
    PatternCps(f64),
}

/// Engine dimensions used for validation.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Limits {
    pub(crate) decks: usize,
    pub(crate) pads: usize,
}

fn finite32(v: f32, name: &str) -> FfiResult<f32> {
    if v.is_finite() {
        Ok(v)
    } else {
        Err(FfiError::invalid(format!("{name} must be finite")))
    }
}

fn finite64(v: f64, name: &str) -> FfiResult<f64> {
    if v.is_finite() {
        Ok(v)
    } else {
        Err(FfiError::invalid(format!("{name} must be finite")))
    }
}

/// Parses one JSON command.
pub(crate) fn parse(json: &str) -> FfiResult<JsonCommand> {
    serde_json::from_str(json)
        .map_err(|e| FfiError::new(SSA_ERR_INVALID_JSON, format!("invalid command: {e}")))
}

impl JsonCommand {
    /// Validates ranges and converts into an [`Action`].
    #[expect(clippy::too_many_lines, reason = "one arm per command, flat by design")]
    pub(crate) fn into_action(self, limits: Limits) -> FfiResult<Action> {
        let deck_ok = |deck: usize| {
            if deck < limits.decks {
                Ok(deck)
            } else {
                Err(FfiError::invalid(format!(
                    "deck {deck} out of range (0..{})",
                    limits.decks
                )))
            }
        };
        let pad_ok = |pad: usize| {
            if pad < limits.pads {
                Ok(pad)
            } else {
                Err(FfiError::invalid(format!(
                    "pad {pad} out of range (0..{})",
                    limits.pads
                )))
            }
        };
        let slot_ok = |slot: usize| {
            if slot < ssa_core::HOT_CUES {
                Ok(slot)
            } else {
                Err(FfiError::invalid(format!(
                    "hot cue slot {slot} out of range (0..{})",
                    ssa_core::HOT_CUES
                )))
            }
        };
        let one = |c: Command| Ok(Action::Send(vec![c]));
        match self {
            Self::Play { deck } => one(Command::Play {
                deck: deck_ok(deck)?,
            }),
            Self::Pause { deck } => one(Command::Pause {
                deck: deck_ok(deck)?,
            }),
            Self::Cue { deck } => {
                let deck = deck_ok(deck)?;
                Ok(Action::Send(vec![
                    Command::CuePress { deck },
                    Command::CueRelease { deck },
                ]))
            }
            Self::CuePress { deck } => one(Command::CuePress {
                deck: deck_ok(deck)?,
            }),
            Self::CueRelease { deck } => one(Command::CueRelease {
                deck: deck_ok(deck)?,
            }),
            Self::Seek { deck, secs } => one(Command::Seek {
                deck: deck_ok(deck)?,
                secs: finite64(secs, "secs")?.max(0.0),
            }),
            Self::SetTempo { deck, ratio } => {
                let ratio = finite64(ratio, "ratio")?;
                if ratio <= 0.0 {
                    return Err(FfiError::invalid("ratio must be > 0"));
                }
                one(Command::SetTempo {
                    deck: deck_ok(deck)?,
                    ratio,
                })
            }
            Self::SetKeylock { deck, on } => one(Command::SetKeylock {
                deck: deck_ok(deck)?,
                on,
            }),
            Self::Jog { deck, bend } => one(Command::Jog {
                deck: deck_ok(deck)?,
                bend: finite64(bend, "bend")?,
            }),
            Self::ScratchStart { deck } => one(Command::ScratchStart {
                deck: deck_ok(deck)?,
            }),
            Self::Scratch { deck, rate } => one(Command::Scratch {
                deck: deck_ok(deck)?,
                rate: finite64(rate, "rate")?,
            }),
            Self::ScratchMove { deck, delta_secs } => Ok(Action::ScratchMove {
                deck: deck_ok(deck)?,
                delta_secs: finite64(delta_secs, "deltaSecs")?,
            }),
            Self::ScratchEnd { deck } => one(Command::ScratchEnd {
                deck: deck_ok(deck)?,
            }),
            Self::SetHotCue { deck, slot } => one(Command::SetHotCue {
                deck: deck_ok(deck)?,
                slot: slot_ok(slot)?,
            }),
            Self::JumpHotCue { deck, slot } => one(Command::JumpHotCue {
                deck: deck_ok(deck)?,
                slot: slot_ok(slot)?,
            }),
            Self::ClearHotCue { deck, slot } => one(Command::ClearHotCue {
                deck: deck_ok(deck)?,
                slot: slot_ok(slot)?,
            }),
            Self::LoopBeats { deck, beats } => {
                let beats = finite64(beats, "beats")?;
                if beats <= 0.0 {
                    return Err(FfiError::invalid("beats must be > 0"));
                }
                one(Command::LoopBeats {
                    deck: deck_ok(deck)?,
                    beats,
                })
            }
            Self::LoopExit { deck } => one(Command::LoopExit {
                deck: deck_ok(deck)?,
            }),
            Self::BeatJump { deck, beats } => one(Command::BeatJump {
                deck: deck_ok(deck)?,
                beats: finite64(beats, "beats")?,
            }),
            Self::Sync {
                deck,
                master,
                max_range,
            } => {
                let deck = deck_ok(deck)?;
                let max_range = match max_range {
                    Some(r) if r.is_finite() && r > 0.0 && r <= 4.0 => Some(r),
                    Some(_) => return Err(FfiError::invalid("maxRange must be in (0, 4]")),
                    None => None,
                };
                let master = match master {
                    Some(m) if m == deck => {
                        return Err(FfiError::invalid("a deck cannot sync to itself"));
                    }
                    Some(m) => Some(deck_ok(m)?),
                    None => None,
                };
                Ok(Action::Sync {
                    deck,
                    master,
                    max_range,
                })
            }
            Self::UnloadDeck { deck } => one(Command::UnloadDeck {
                deck: deck_ok(deck)?,
            }),
            Self::LoadDeckFile {
                deck,
                path,
                bpm,
                first_beat_secs,
            } => Ok(Action::LoadDeckFile {
                deck: deck_ok(deck)?,
                path,
                bpm: finite64(bpm, "bpm")?,
                first_beat_secs: finite64(first_beat_secs, "firstBeatSecs")?,
            }),
            Self::SetTrim { deck, gain, db } => {
                let gain = match (gain, db) {
                    (Some(g), None) => finite32(g, "gain")?.max(0.0),
                    (None, Some(db)) => ssa_dsp::db_to_gain(finite32(db, "db")?),
                    _ => return Err(FfiError::invalid("setTrim needs exactly one of gain or db")),
                };
                one(Command::SetTrim {
                    deck: deck_ok(deck)?,
                    gain,
                })
            }
            Self::SetEq {
                deck,
                low,
                mid,
                high,
            } => one(Command::SetEq {
                deck: deck_ok(deck)?,
                low: finite32(low, "low")?.max(0.0),
                mid: finite32(mid, "mid")?.max(0.0),
                high: finite32(high, "high")?.max(0.0),
            }),
            Self::SetFilter { deck, value } => one(Command::SetFilter {
                deck: deck_ok(deck)?,
                value: finite32(value, "value")?.clamp(-1.0, 1.0),
            }),
            Self::SetFader { deck, value } => one(Command::SetFader {
                deck: deck_ok(deck)?,
                value: finite32(value, "value")?.clamp(0.0, 1.0),
            }),
            Self::SetPfl { deck, on } => one(Command::SetPfl {
                deck: deck_ok(deck)?,
                on,
            }),
            Self::SetXfaderAssign { deck, assign } => one(Command::SetXfaderAssign {
                deck: deck_ok(deck)?,
                assign: match assign {
                    JsonAssign::A => XfaderAssign::A,
                    JsonAssign::B => XfaderAssign::B,
                    JsonAssign::Thru => XfaderAssign::Thru,
                },
            }),
            Self::SetCrossfader { value } => one(Command::SetCrossfader(
                finite32(value, "value")?.clamp(-1.0, 1.0),
            )),
            Self::SetCrossfaderCurve { curve } => one(Command::SetCrossfaderCurve(match curve {
                JsonCurve::Smooth => CrossfaderCurve::Smooth,
                JsonCurve::Linear => CrossfaderCurve::Linear,
                JsonCurve::Scratch => CrossfaderCurve::Scratch,
            })),
            Self::SetCueMix { value } => one(Command::SetCueMix(
                finite32(value, "value")?.clamp(0.0, 1.0),
            )),
            Self::SetCueVolume { value } => {
                one(Command::SetCueVolume(finite32(value, "value")?.max(0.0)))
            }
            Self::SetMasterVolume { value } => {
                one(Command::SetMasterVolume(finite32(value, "value")?.max(0.0)))
            }
            Self::SetPadsVolume { value } => {
                one(Command::SetPadsVolume(finite32(value, "value")?.max(0.0)))
            }
            Self::SetMasterEq { preset } => one(Command::SetMasterEq(preset.to_preset()?)),
            Self::SetCueEq { preset } => one(Command::SetCueEq(preset.to_preset()?)),
            Self::SetQuantize { on } => one(Command::SetQuantize(on)),
            Self::SetCueRouting { routing } => Ok(Action::Routing(routing.into())),
            Self::LoadPadFile {
                pad,
                path,
                start_secs,
                end_secs,
            } => Ok(Action::LoadPadFile {
                pad: pad_ok(pad)?,
                path,
                start_secs: finite64(start_secs, "startSecs")?,
                end_secs: finite64(end_secs, "endSecs")?,
            }),
            Self::PrepareInstruments => Ok(Action::PrepareInstruments),
            Self::LoadInstrumentZones { voice, zones } => {
                if zones.is_empty() || zones.len() > MAX_ZONES {
                    return Err(FfiError::invalid(format!(
                        "loadInstrumentZones needs 1..={MAX_ZONES} zones"
                    )));
                }
                let zones = zones
                    .iter()
                    .enumerate()
                    .map(|(i, z)| z.to_zone(i))
                    .collect::<FfiResult<Vec<_>>>()?;
                Ok(Action::LoadInstrumentZones { voice, zones })
            }
            Self::ResetInstrumentVoice { voice } => Ok(Action::ResetInstrumentVoice(voice)),
            Self::PreviewPlay {
                path,
                start_secs,
                max_secs,
            } => {
                if path.is_empty() {
                    return Err(FfiError::invalid("previewPlay needs a path"));
                }
                let max_secs = finite64(max_secs, "maxSecs")?;
                if max_secs <= 0.0 {
                    return Err(FfiError::invalid("maxSecs must be > 0"));
                }
                Ok(Action::PreviewPlay {
                    path,
                    start_secs: finite64(start_secs, "startSecs")?.max(0.0),
                    max_secs: max_secs.min(crate::preview::MAX_PREVIEW_SECS),
                })
            }
            Self::PreviewStop => Ok(Action::PreviewStop),
            Self::RecordStart { path, format } => Ok(Action::RecordStart { path, format }),
            Self::RecordStop { reason } => Ok(Action::RecordStop(reason)),
            Self::ClearPad { pad } => one(Command::ClearPad { pad: pad_ok(pad)? }),
            Self::SetPadParams { pad, params } => one(Command::SetPadParams {
                pad: pad_ok(pad)?,
                params: params.to_params()?,
            }),
            Self::PadOn { pad, velocity } => one(Command::PadOn {
                pad: pad_ok(pad)?,
                velocity: finite32(velocity, "velocity")?.clamp(0.0, 1.0),
            }),
            Self::PadOff { pad } => one(Command::PadOff { pad: pad_ok(pad)? }),
            Self::NoteRepeat {
                pad,
                interval_beats,
                swing,
                velocity,
            } => {
                let interval_beats = finite64(interval_beats, "intervalBeats")?;
                if interval_beats <= 0.0 {
                    return Err(FfiError::invalid("intervalBeats must be > 0"));
                }
                one(Command::NoteRepeat {
                    pad: pad.map(pad_ok).transpose()?,
                    interval_beats,
                    swing: finite32(swing, "swing")?.clamp(0.0, 0.5),
                    velocity: finite32(velocity, "velocity")?.clamp(0.0, 1.0),
                })
            }
            Self::SetBpm { bpm } => {
                let bpm = finite64(bpm, "bpm")?;
                if bpm <= 0.0 {
                    return Err(FfiError::invalid("bpm must be > 0"));
                }
                Ok(Action::Bpm(bpm))
            }
            Self::PatternSchedule {
                slot,
                ast,
                quantize,
                restart,
            } => Ok(Action::PatternSchedule {
                slot,
                pattern: crate::pattern::parse_doc(&ast.to_string())?,
                restart,
                quantize: match quantize {
                    JsonQuantize::Now => ssa_pattern::Quantize::Immediate,
                    JsonQuantize::Cycle => ssa_pattern::Quantize::Cycle,
                    JsonQuantize::Bar => ssa_pattern::Quantize::Bar(crate::pattern::CYCLES_PER_BAR),
                },
            }),
            Self::PatternStop { slot } => Ok(Action::PatternStop(slot)),
            Self::PatternStopAll => Ok(Action::PatternStopAll),
            Self::Silence => Ok(Action::Silence),
            Self::PatternSetSoundMap { bank, map } => Ok(Action::PatternSoundMap(bank, map)),
            Self::PatternSetCps { cps } => {
                let cps = finite64(cps, "cps")?;
                if cps <= 0.0 {
                    return Err(FfiError::invalid("cps must be > 0"));
                }
                Ok(Action::PatternCps(cps))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    #![expect(clippy::unwrap_used, reason = "tests")]

    use super::*;

    const LIMITS: Limits = Limits {
        decks: 2,
        pads: 128,
    };

    #[test]
    fn parses_camel_case_commands() {
        let c = parse(r#"{"type":"setTempo","deck":1,"ratio":1.05}"#).unwrap();
        assert_eq!(
            c,
            JsonCommand::SetTempo {
                deck: 1,
                ratio: 1.05
            }
        );
        let c = parse(r#"{"type":"scratchMove","deck":0,"deltaSecs":-0.01}"#).unwrap();
        assert_eq!(
            c,
            JsonCommand::ScratchMove {
                deck: 0,
                delta_secs: -0.01
            }
        );
    }

    #[test]
    fn rejects_unknown_type_and_fields() {
        assert!(parse(r#"{"type":"explode"}"#).is_err());
        assert!(parse(r#"{"type":"play","deck":0,"extra":1}"#).is_err());
    }

    #[test]
    fn validates_ranges() {
        let e = parse(r#"{"type":"play","deck":2}"#)
            .unwrap()
            .into_action(LIMITS)
            .unwrap_err();
        assert_eq!(e.code, crate::error::SSA_ERR_INVALID_ARGUMENT);
        assert!(
            parse(r#"{"type":"setTrim","deck":0}"#)
                .unwrap()
                .into_action(LIMITS)
                .is_err()
        );
        assert!(
            parse(r#"{"type":"setHotCue","deck":0,"slot":8}"#)
                .unwrap()
                .into_action(LIMITS)
                .is_err()
        );
    }

    #[test]
    fn cue_tap_is_press_then_release() {
        let a = parse(r#"{"type":"cue","deck":0}"#)
            .unwrap()
            .into_action(LIMITS)
            .unwrap();
        let Action::Send(cmds) = a else {
            panic!("expected send")
        };
        assert!(matches!(
            cmds.as_slice(),
            [
                Command::CuePress { deck: 0 },
                Command::CueRelease { deck: 0 }
            ]
        ));
    }

    #[test]
    fn instrument_zones_and_preview_parse() {
        const LIMITS: Limits = Limits {
            decks: 2,
            pads: 432,
        };
        let a = parse(
            r#"{"type":"loadInstrumentZones","voice":"piano","zones":[{"path":"/a.flac","lokey":36,"hikey":38,"rootKey":37,"lovel":1,"hivel":127,"tuneCents":-10,"gainDb":-3,"sha256":"x"}]}"#,
        )
        .unwrap()
        .into_action(LIMITS)
        .unwrap();
        let Action::LoadInstrumentZones { voice, zones } = a else {
            panic!()
        };
        assert_eq!(voice, InstrumentVoice::Piano);
        assert_eq!((zones[0].root_key, zones[0].tune_cents), (37, -10.0));
        assert!(
            parse(r#"{"type":"loadInstrumentZones","voice":"piano","zones":[{"path":"/a","lokey":40,"hikey":38,"rootKey":39}]}"#)
                .unwrap()
                .into_action(LIMITS)
                .is_err()
        );
        assert!(parse(r#"{"type":"resetInstrumentVoice","voice":"tuba"}"#).is_err());
        let a = parse(r#"{"type":"previewPlay","path":"/x.flac"}"#)
            .unwrap()
            .into_action(LIMITS)
            .unwrap();
        assert!(
            matches!(a, Action::PreviewPlay { start_secs, max_secs, .. } if start_secs == 0.0 && max_secs == 12.0)
        );
        assert!(matches!(
            parse(r#"{"type":"previewStop"}"#)
                .unwrap()
                .into_action(LIMITS)
                .unwrap(),
            Action::PreviewStop
        ));
    }

    #[test]
    fn eq_preset_and_pad_params_parse() {
        let a = parse(
            r#"{"type":"setCueEq","preset":{"preampDb":-3,"bands":[{"kind":"lowShelf","freqHz":105,"gainDb":4,"q":0.7}]}}"#,
        )
        .unwrap()
        .into_action(LIMITS)
        .unwrap();
        assert!(matches!(a, Action::Send(ref c) if matches!(c[0], Command::SetCueEq(_))));
        let a = parse(r#"{"type":"setPadParams","pad":3,"params":{"mode":"gate","chokeGroup":1}}"#)
            .unwrap()
            .into_action(LIMITS)
            .unwrap();
        let Action::Send(c) = a else { panic!() };
        let Command::SetPadParams { params, .. } = &c[0] else {
            panic!()
        };
        assert_eq!(
            (params.mode, params.choke_group, params.gain),
            (PadMode::Gate, 1, 1.0)
        );
    }
}
