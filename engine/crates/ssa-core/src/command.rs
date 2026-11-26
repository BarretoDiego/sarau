use std::sync::Arc;

use ssa_dsp::{AudioBuffer, CrossfaderCurve, EqPreset};
use ssa_stretch::KeylockStretcher;

/// Index of a deck (`0..EngineConfig::decks`).
pub type DeckId = usize;
/// Index of a pad slot (`bank * 16 + pad`, `0..EngineConfig::pads`).
pub type PadId = usize;

/// Which side of the crossfader a channel is on.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum XfaderAssign {
    /// Left side.
    A,
    /// Right side.
    B,
    /// Ignores the crossfader.
    #[default]
    Thru,
}

/// Beatgrid facts the deck needs for SYNC, quantize, loops and beat jumps.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BeatInfo {
    /// Original tempo of the track.
    pub bpm: f64,
    /// Time of the first beat, in seconds from the start of the file.
    pub first_beat_secs: f64,
}

/// How a pad plays its sample.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum PadMode {
    /// Plays to the end; note-off is ignored (MPC "one shot").
    #[default]
    OneShot,
    /// Plays while held; note-off releases.
    Gate,
}

/// Most sample alternatives a pad rotates through (round-robin).
pub const MAX_PAD_SAMPLES: usize = 4;

/// How a sample loops while its (gate-mode) note is held.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LoopMode {
    /// Loops while held and through the release.
    Continuous,
    /// Loops while held; on release it plays on to the end of the sample.
    Sustain,
}

/// Loop region of a sample, in source frames: `[start, end)`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SampleLoop {
    /// How the loop behaves.
    pub mode: LoopMode,
    /// First looped frame.
    pub start: usize,
    /// End of the loop (exclusive).
    pub end: usize,
}

/// One sample alternative of a pad.
#[derive(Clone, Debug)]
pub struct PadSample {
    /// Source audio (shared by `Arc` with other pads).
    pub audio: Arc<AudioBuffer>,
    /// First frame of the region.
    pub start: usize,
    /// End frame (exclusive).
    pub end: usize,
    /// Optional loop (gate-mode pads only).
    pub sample_loop: Option<SampleLoop>,
    /// Added to the pad's `pitch_semitones`.
    pub pitch_semitones: f32,
    /// Multiplies the pad's gain.
    pub gain: f32,
}

impl PadSample {
    /// A whole buffer, no loop, no offset.
    #[must_use]
    pub fn whole(audio: Arc<AudioBuffer>) -> Self {
        let end = audio.frames();
        Self {
            audio,
            start: 0,
            end,
            sample_loop: None,
            pitch_semitones: 0.0,
            gain: 1.0,
        }
    }
}

/// The alternatives a pad cycles through, one per hit in order (round-robin).
/// Boxed in [`Command::LoadPadSamples`]; the emptied box comes back as garbage.
#[derive(Clone, Debug, Default)]
pub struct PadSamples {
    /// Filled from the front; `None` ends the list.
    pub samples: [Option<PadSample>; MAX_PAD_SAMPLES],
}

/// Output bus of a pad.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum PadBus {
    /// The pads bus (pads volume, master).
    #[default]
    Pads,
    /// Library preview: master and headphones at unity, ignoring the pads volume
    /// (like a PFL'd channel that is also on air).
    Preview,
}

/// Per-pad sound parameters.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PadParams {
    /// Linear gain.
    pub gain: f32,
    /// Transpose in semitones (varispeed, like an MPC "tune").
    pub pitch_semitones: f32,
    /// Pan in `[-1, 1]`.
    pub pan: f32,
    /// Pads sharing a non-zero group cut each other (open/closed hi-hat).
    pub choke_group: u8,
    /// One-shot or gate.
    pub mode: PadMode,
    /// A new hit fades out the previous voice of the same pad instead of layering.
    pub mono: bool,
    /// Attack time in ms.
    pub attack_ms: f32,
    /// Release time in ms (gate release and choke).
    pub release_ms: f32,
    /// Output bus.
    pub bus: PadBus,
}

impl Default for PadParams {
    fn default() -> Self {
        Self {
            gain: 1.0,
            pitch_semitones: 0.0,
            pan: 0.0,
            choke_group: 0,
            mode: PadMode::OneShot,
            mono: false,
            attack_ms: 0.5,
            release_ms: 40.0,
            bus: PadBus::Pads,
        }
    }
}

/// Everything the control side can ask of the audio thread.
///
/// Commands carry owned data in (buffers, stretchers); anything they replace is
/// sent back through the garbage queue so nothing is freed on the audio thread.
#[derive(Debug)]
pub enum Command {
    /// Loads a track into a deck (paused at the start or the first beat).
    LoadDeck {
        /// Target deck.
        deck: DeckId,
        /// Decoded audio.
        audio: Arc<AudioBuffer>,
        /// Beatgrid, when analysed.
        beat: Option<BeatInfo>,
        /// Stretcher built for this buffer's sample rate (allocates, so built off-thread).
        stretcher: Box<KeylockStretcher>,
    },
    /// Empties a deck.
    UnloadDeck {
        /// Target deck.
        deck: DeckId,
    },
    /// Starts playback.
    Play {
        /// Target deck.
        deck: DeckId,
    },
    /// Pauses playback.
    Pause {
        /// Target deck.
        deck: DeckId,
    },
    /// CDJ-style cue button pressed.
    CuePress {
        /// Target deck.
        deck: DeckId,
    },
    /// CDJ-style cue button released.
    CueRelease {
        /// Target deck.
        deck: DeckId,
    },
    /// Jumps to a position.
    Seek {
        /// Target deck.
        deck: DeckId,
        /// Position in seconds.
        secs: f64,
    },
    /// Sets the tempo ratio (1.0 = original). Clears SYNC.
    SetTempo {
        /// Target deck.
        deck: DeckId,
        /// Playback rate.
        ratio: f64,
    },
    /// Keeps pitch while the tempo changes.
    SetKeylock {
        /// Target deck.
        deck: DeckId,
        /// On/off.
        on: bool,
    },
    /// Pitch-bend nudge from the jog wheel edge (temporary rate offset).
    Jog {
        /// Target deck.
        deck: DeckId,
        /// Rate offset, e.g. `0.04` = 4 % faster while held.
        bend: f64,
    },
    /// Finger on the platter: the deck now follows scratch gestures.
    ScratchStart {
        /// Target deck.
        deck: DeckId,
    },
    /// Platter velocity while scratching, as a playback rate (`-1.0` = backwards at normal speed).
    Scratch {
        /// Target deck.
        deck: DeckId,
        /// Platter rate.
        rate: f64,
    },
    /// Plays no more than the signed displacement requested by the gesture.
    ScratchMove {
        /// Target deck.
        deck: DeckId,
        /// Additional movement in source seconds. Zero cancels remaining motion.
        delta_secs: f64,
        /// Estimated gesture speed, in normal playback rate multiples.
        rate: f64,
    },
    /// Finger released: the platter spins back up to the tempo.
    ScratchEnd {
        /// Target deck.
        deck: DeckId,
    },
    /// Stores a hot cue at the current (quantized) position.
    SetHotCue {
        /// Target deck.
        deck: DeckId,
        /// Slot `0..8`.
        slot: usize,
    },
    /// Jumps to a hot cue and plays.
    JumpHotCue {
        /// Target deck.
        deck: DeckId,
        /// Slot `0..8`.
        slot: usize,
    },
    /// Deletes a hot cue.
    ClearHotCue {
        /// Target deck.
        deck: DeckId,
        /// Slot `0..8`.
        slot: usize,
    },
    /// Starts an auto-loop of `beats` beats from the nearest beat.
    LoopBeats {
        /// Target deck.
        deck: DeckId,
        /// Length in beats (e.g. 0.25 … 32).
        beats: f64,
    },
    /// Leaves the loop and keeps playing.
    LoopExit {
        /// Target deck.
        deck: DeckId,
    },
    /// Moves the playhead (and an active loop) by `beats`.
    BeatJump {
        /// Target deck.
        deck: DeckId,
        /// Signed beats.
        beats: f64,
    },
    /// Matches tempo and beat phase to `master`, and keeps following its tempo.
    ///
    /// The tempo ratio is folded by octaves (half/double time) to the one closest to 1. With
    /// `max_range` (e.g. `0.08` for the ±8 % pitch fader) the sync is refused when even the folded
    /// ratio falls outside `1 ± max_range`, and the following tempo is clamped to it.
    Sync {
        /// Deck to adjust.
        deck: DeckId,
        /// Deck to follow.
        master: DeckId,
        /// Pitch range the synced deck may use (`None`: unlimited).
        max_range: Option<f64>,
    },
    /// Channel trim (linear).
    SetTrim {
        /// Target deck.
        deck: DeckId,
        /// Linear gain.
        gain: f32,
    },
    /// Channel 3-band isolator gains (linear, 0 = kill).
    SetEq {
        /// Target deck.
        deck: DeckId,
        /// Low gain.
        low: f32,
        /// Mid gain.
        mid: f32,
        /// High gain.
        high: f32,
    },
    /// Channel filter knob `[-1, 1]`.
    SetFilter {
        /// Target deck.
        deck: DeckId,
        /// Knob.
        value: f32,
    },
    /// Channel fader `[0, 1]`.
    SetFader {
        /// Target deck.
        deck: DeckId,
        /// Fader position.
        value: f32,
    },
    /// Headphone pre-listen of a channel.
    SetPfl {
        /// Target deck.
        deck: DeckId,
        /// On/off.
        on: bool,
    },
    /// Crossfader side of a channel.
    SetXfaderAssign {
        /// Target deck.
        deck: DeckId,
        /// Side.
        assign: XfaderAssign,
    },
    /// Crossfader position `[-1, 1]`.
    SetCrossfader(f32),
    /// Crossfader response.
    SetCrossfaderCurve(CrossfaderCurve),
    /// Headphone blend: 0 = cue only, 1 = master only.
    SetCueMix(f32),
    /// Headphone level (linear).
    SetCueVolume(f32),
    /// Master level (linear).
    SetMasterVolume(f32),
    /// Pads bus level (linear).
    SetPadsVolume(f32),
    /// Listening EQ on the master output.
    SetMasterEq(EqPreset),
    /// Listening EQ on the headphone (cue) output — e.g. an AutoEq profile of the user's headphones.
    SetCueEq(EqPreset),
    /// Snap hot cues, loops and cue points to the beatgrid.
    SetQuantize(bool),
    /// Assigns a sample region to a pad.
    LoadPad {
        /// Target pad.
        pad: PadId,
        /// Source audio (often shared by many pads after a chop).
        audio: Arc<AudioBuffer>,
        /// First frame of the region.
        start: usize,
        /// End frame (exclusive).
        end: usize,
    },
    /// Assigns up to [`MAX_PAD_SAMPLES`] alternatives (round-robin, loops) to a pad.
    LoadPadSamples {
        /// Target pad.
        pad: PadId,
        /// Alternatives, built off-thread.
        samples: Box<PadSamples>,
    },
    /// Removes a pad's sample.
    ClearPad {
        /// Target pad.
        pad: PadId,
    },
    /// Sets a pad's sound parameters.
    SetPadParams {
        /// Target pad.
        pad: PadId,
        /// Parameters.
        params: PadParams,
    },
    /// Pad hit.
    PadOn {
        /// Target pad.
        pad: PadId,
        /// Velocity `0..1`.
        velocity: f32,
    },
    /// Pad released.
    PadOff {
        /// Target pad.
        pad: PadId,
    },
    /// Note repeat on a held pad; `None` stops it.
    NoteRepeat {
        /// Pad to repeat, `None` = off.
        pad: Option<PadId>,
        /// Interval in beats (0.125 = 1/32 note).
        interval_beats: f64,
        /// Swing amount `0..0.5` applied to every second hit.
        swing: f32,
        /// Velocity of the repeated hits.
        velocity: f32,
    },
    /// Tempo of the pads clock (note repeat).
    SetBpm(f64),
    /// Starts copying the post-limiter master into the tap (replaces a previous tap).
    StartRecording(Box<crate::record::RecordTap>),
    /// Removes the recording tap (closed, then handed back as garbage).
    StopRecording,
}

/// A command scheduled for an exact engine frame (`None` = as soon as possible).
#[derive(Debug)]
pub struct Event {
    /// Engine frame clock value at which to apply.
    pub at_frame: Option<u64>,
    /// What to do.
    pub command: Command,
}

/// Objects the audio thread hands back to be freed on the control side.
#[derive(Debug)]
pub enum Garbage {
    /// A buffer no longer referenced by the engine.
    Audio(Arc<AudioBuffer>),
    /// A stretcher from a previous load.
    Stretcher(Box<KeylockStretcher>),
    /// The (emptied) box of a [`Command::LoadPadSamples`].
    PadSamples(Box<PadSamples>),
    /// A recording tap that left the engine.
    RecordTap(Box<crate::record::RecordTap>),
}
