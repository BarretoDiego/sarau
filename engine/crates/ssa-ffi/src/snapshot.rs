//! Fixed-size `#[repr(C)]` telemetry structs, cheap to fill at 60–120 Hz.

use ssa_core::{EngineSnapshot, HOT_CUES};

/// Most decks a snapshot carries.
pub const SSA_MAX_DECKS: usize = 4;
/// Hot cue slots per deck.
pub const SSA_HOT_CUES: usize = 8;
const _: () = assert!(
    SSA_HOT_CUES == HOT_CUES,
    "keep the C header in sync with ssa-core"
);
/// Bytes reserved for the device name in [`SsaOutputInfo`] (NUL-terminated, truncated).
pub const SSA_DEVICE_NAME_LEN: usize = 128;

/// One deck. Booleans are `0`/`1`; absent values are `-1.0` (hot cues, loop) or `0.0` (bpm).
#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SsaDeckSnapshot {
    /// A track is loaded.
    pub loaded: u8,
    /// Transport running.
    pub playing: u8,
    /// Keylock on.
    pub keylock: u8,
    /// A loop is active (`loop_start_secs`/`loop_end_secs` valid).
    pub loop_active: u8,
    /// Reached the end of the track.
    pub ended: u8,
    /// Headphone pre-listen on (mirrored from the last `setPfl`).
    pub pfl: u8,
    /// Deck followed by SYNC, `-1` when not synced.
    pub synced_to: i8,
    /// Padding, always 0.
    pub reserved: u8,
    /// Rendered position in seconds (subtract output latency for the audible position).
    pub position_secs: f64,
    /// Track length in seconds.
    pub duration_secs: f64,
    /// Instantaneous rate including jog/scratch.
    pub rate: f64,
    /// Tempo fader ratio.
    pub tempo: f64,
    /// Track BPM × tempo, `0.0` without a beatgrid.
    pub effective_bpm: f64,
    /// Loop start in seconds, `-1.0` without a loop.
    pub loop_start_secs: f64,
    /// Loop end in seconds, `-1.0` without a loop.
    pub loop_end_secs: f64,
    /// Hot cue positions in seconds, `-1.0` for empty slots.
    pub hot_cues: [f64; SSA_HOT_CUES],
    /// Post-fader peak level (decaying), linear.
    pub vu: f32,
    /// Padding, always 0.
    pub reserved2: u32,
}

impl Default for SsaDeckSnapshot {
    fn default() -> Self {
        Self {
            loaded: 0,
            playing: 0,
            keylock: 0,
            loop_active: 0,
            ended: 0,
            pfl: 0,
            synced_to: -1,
            reserved: 0,
            position_secs: 0.0,
            duration_secs: 0.0,
            rate: 0.0,
            tempo: 1.0,
            effective_bpm: 0.0,
            loop_start_secs: -1.0,
            loop_end_secs: -1.0,
            hot_cues: [-1.0; SSA_HOT_CUES],
            vu: 0.0,
            reserved2: 0,
        }
    }
}

/// Whole-engine telemetry.
#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct SsaSnapshot {
    /// Valid entries in `decks`.
    pub deck_count: u32,
    /// Sampler voices currently sounding.
    pub active_voices: u32,
    /// Per-deck state.
    pub decks: [SsaDeckSnapshot; SSA_MAX_DECKS],
    /// Engine frame clock (frames rendered so far); use it for `at_frame` scheduling.
    pub frame: u64,
    /// Engine sample rate.
    pub sample_rate: u32,
    /// Output running (`0`/`1`).
    pub running: u32,
    /// Master peak level.
    pub master_vu: f32,
    /// Headphone peak level.
    pub cue_vu: f32,
    /// Pads bus peak level.
    pub pads_vu: f32,
    /// Render time / block duration (1.0 = about to drop out).
    pub dsp_load: f32,
    /// Master limiter gain (1.0 = not limiting).
    pub limiter_gain: f32,
    /// Crossfader position `[-1, 1]` (mirrored from the last command).
    pub crossfader: f32,
    /// Buffer under/overruns of the current output stream.
    pub xruns: u64,
    /// Other stream errors (device unplugged…) of the current output stream.
    pub stream_errors: u64,
    /// Objects leaked because the garbage queue was full (should stay 0).
    pub dropped_garbage: u64,
}

/// What the output stream actually opened.
#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SsaOutputInfo {
    /// `1` while the device stream is running.
    pub running: u32,
    /// Stream sample rate (equals the engine rate).
    pub sample_rate: u32,
    /// Device channel count.
    pub channels: u32,
    /// Buffer size in frames, `0` if the backend does not report one.
    pub buffer_frames: u32,
    /// `SSA_ROUTING_*` in effect (or requested, when stopped).
    pub routing: u32,
    /// Padding, always 0.
    pub reserved: u32,
    /// Buffer under/overruns since start.
    pub xruns: u64,
    /// Other stream errors since start.
    pub stream_errors: u64,
    /// Device name, NUL-terminated UTF-8 (empty when stopped).
    pub device_name: [u8; SSA_DEVICE_NAME_LEN],
}

impl Default for SsaOutputInfo {
    fn default() -> Self {
        Self {
            running: 0,
            sample_rate: 0,
            channels: 0,
            buffer_frames: 0,
            routing: 0,
            reserved: 0,
            xruns: 0,
            stream_errors: 0,
            device_name: [0; SSA_DEVICE_NAME_LEN],
        }
    }
}

/// Copies `name` into a fixed buffer, truncating on a UTF-8 boundary and NUL-terminating.
pub(crate) fn write_name(dst: &mut [u8; SSA_DEVICE_NAME_LEN], name: &str) {
    let mut end = name.len().min(SSA_DEVICE_NAME_LEN - 1);
    while !name.is_char_boundary(end) {
        end -= 1;
    }
    dst.fill(0);
    dst[..end].copy_from_slice(&name.as_bytes()[..end]);
}

/// Converts the engine snapshot (plus mirrored mixer state) into the C struct.
pub(crate) fn fill(src: &EngineSnapshot, pfl: &[bool], crossfader: f32, out: &mut SsaSnapshot) {
    *out = SsaSnapshot::default();
    let n = src.decks.len().min(SSA_MAX_DECKS);
    out.deck_count = u32::try_from(n).unwrap_or(0);
    for (i, (dst, d)) in out.decks.iter_mut().zip(&src.decks).enumerate() {
        *dst = SsaDeckSnapshot {
            loaded: u8::from(d.loaded),
            playing: u8::from(d.playing),
            keylock: u8::from(d.keylock),
            loop_active: u8::from(d.loop_secs.is_some()),
            ended: u8::from(d.ended),
            pfl: u8::from(pfl.get(i).copied().unwrap_or(false)),
            synced_to: d.synced_to.and_then(|s| i8::try_from(s).ok()).unwrap_or(-1),
            reserved: 0,
            position_secs: d.position_secs,
            duration_secs: d.duration_secs,
            rate: d.rate,
            tempo: d.tempo,
            effective_bpm: d.effective_bpm.unwrap_or(0.0),
            loop_start_secs: d.loop_secs.map_or(-1.0, |l| l.0),
            loop_end_secs: d.loop_secs.map_or(-1.0, |l| l.1),
            hot_cues: d.hot_cues.map(|c| c.unwrap_or(-1.0)),
            vu: d.vu,
            reserved2: 0,
        };
    }
    out.active_voices = src.active_voices;
    out.frame = src.frame;
    out.master_vu = src.master_vu;
    out.cue_vu = src.cue_vu;
    out.pads_vu = src.pads_vu;
    out.dsp_load = src.dsp_load;
    out.limiter_gain = src.limiter_gain;
    out.dropped_garbage = src.dropped_garbage;
    out.crossfader = crossfader;
}
