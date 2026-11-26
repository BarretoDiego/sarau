//! Realtime engine of Sarau: DJ decks, pad sampler, mixer with cue bus and listening EQ.
//!
//! Split in two halves created by [`create_engine`]:
//! - [`Engine`] lives on the audio thread and renders master + headphone (cue) buses;
//! - [`EngineHandle`] lives on the control thread, sends [`Command`]s through a
//!   lock-free queue and reads an [`EngineSnapshot`] from shared atomics.
//!
//! Rules from `docs/creative/audio-engine.md` §3.2 hold: after construction the
//! render path never allocates, locks or frees (enforced by tests with `assert_no_alloc`);
//! replaced buffers travel back to the control side as [`Garbage`].
//!
//! This is the F0 engine: a fixed topology (decks → channels → crossfader → master,
//! pads bus, cue bus). The general compiled graph of the Estúdio mode (tracks, plugins,
//! PDC) grows from here in `ssa-session`/`ssa-graph`.

mod command;
mod deck;
mod engine;
mod record;
mod sampler;
mod telemetry;

pub use command::{
    BeatInfo, Command, DeckId, Event, Garbage, LoopMode, MAX_PAD_SAMPLES, PadBus, PadId, PadMode,
    PadParams, PadSample, PadSamples, SampleLoop, XfaderAssign,
};
pub use engine::{Engine, EngineHandle, create_engine, sync_tempo_ratio};
pub use record::{RecordReader, RecordTap, record_tap};
pub use ssa_stretch::StretchQuality;
pub use telemetry::{DeckSnapshot, EngineSnapshot};

/// Hot cue slots per deck.
pub const HOT_CUES: usize = 8;

/// Engine dimensions, fixed at creation (everything is pre-allocated from these).
#[derive(Clone, Debug, PartialEq)]
pub struct EngineConfig {
    /// Device sample rate.
    pub sample_rate: u32,
    /// Largest render block; bigger device buffers are rendered in chunks.
    pub max_block: usize,
    /// Number of decks (2 on phones, up to 4 on iPad/desktop).
    pub decks: usize,
    /// Pad slots (8 banks × 16 = 128).
    pub pads: usize,
    /// Sampler polyphony.
    pub pad_voices: usize,
    /// Command queue capacity.
    pub command_capacity: usize,
    /// Keylock quality.
    pub stretch_quality: StretchQuality,
}
