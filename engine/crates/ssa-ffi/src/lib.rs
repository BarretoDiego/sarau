//! Stable C ABI of the Sarau audio engine (`docs/creative/audio-engine.md` §9).
//!
//! No audio logic lives here: this crate only adapts `ssa-core` (realtime engine),
//! `ssa-io` (device output), `ssa-media` (decoding) and `ssa-analysis` (feature `analysis`)
//! to a C interface consumed by the Expo module (Swift on iOS, Kotlin + JNI on Android).
//!
//! Conventions:
//! - `SsaEngine*` is opaque; create with [`ssa_engine_new`], free with [`ssa_engine_free`].
//! - Every call returns a status (`SSA_OK` = 0, negative `SSA_ERR_*`) or a value with a
//!   documented sentinel; the message of the last failure on the calling thread is
//!   available through [`ssa_last_error`]. Panics never cross the boundary.
//! - All calls are control-thread calls (any thread, internally synchronised) and may
//!   allocate; none of them runs on, or blocks, the audio thread.
//! - Commands go through [`ssa_engine_command_json`] (one JSON object per call, see
//!   `command.rs`), plus typed fast paths for gestures sent per touch move.
// The workspace denies `unsafe_code`; an FFI crate cannot avoid it. Every unsafe block
// carries a SAFETY comment, and every pointer-taking function is `unsafe extern "C"`.
#![allow(unsafe_code)]

mod command;
mod engine;
mod error;
mod instruments;
#[cfg(feature = "jni")]
mod jni;
mod pattern;
mod preview;
mod recording;
mod snapshot;
mod zones;

use std::ffi::{CStr, c_char};

use ssa_core::{Command, EngineConfig, StretchQuality};
use ssa_io::CueRouting;

pub use engine::SsaEngine;
pub use error::{
    SSA_ERR_ALREADY_RUNNING, SSA_ERR_BUFFER_TOO_SMALL, SSA_ERR_BUSY, SSA_ERR_DEVICE,
    SSA_ERR_INVALID_ARGUMENT, SSA_ERR_INVALID_JSON, SSA_ERR_MEDIA, SSA_ERR_NOT_RUNNING,
    SSA_ERR_NULL, SSA_ERR_PANIC, SSA_ERR_QUEUE_FULL, SSA_ERR_UTF8, SSA_OK,
};
pub use pattern::{SSA_QUANTIZE_BAR, SSA_QUANTIZE_CYCLE, SSA_QUANTIZE_NOW};
pub use snapshot::{
    SSA_DEVICE_NAME_LEN, SSA_HOT_CUES, SSA_MAX_DECKS, SsaDeckSnapshot, SsaOutputInfo, SsaSnapshot,
};

use crate::error::{FfiError, FfiResult, guard, guard_value};

/// ABI version; bumped on any incompatible change of this header.
pub const SSA_ABI_VERSION: u32 = 1;

/// Routing: channels 1/2 = master, cue discarded.
pub const SSA_ROUTING_MASTER_ONLY: u32 = 0;
/// Routing: one stereo output, left = master mono, right = cue mono.
pub const SSA_ROUTING_SPLIT_MONO: u32 = 1;
/// Routing: 1/2 = master, 3/4 = cue (4-output interface).
pub const SSA_ROUTING_FOUR_CHANNEL: u32 = 2;

/// Keylock quality: best (iPad/Mac).
pub const SSA_STRETCH_HIGH: u32 = 0;
/// Keylock quality: cheaper (phones with several keylocked decks).
pub const SSA_STRETCH_ECONOMY: u32 = 1;

/// Peaks band: lows.
pub const SSA_BAND_LOW: u32 = 0;
/// Peaks band: mids.
pub const SSA_BAND_MID: u32 = 1;
/// Peaks band: highs.
pub const SSA_BAND_HIGH: u32 = 2;
/// Peaks band: full range.
pub const SSA_BAND_OVERALL: u32 = 3;

/// Engine dimensions. A zero field takes the default (see [`ssa_config_default`]).
#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SsaConfig {
    /// Engine/device sample rate; 0 = the default output device's rate (48 kHz if unknown).
    /// On iOS pass the active `AVAudioSession` rate.
    pub sample_rate: u32,
    /// Largest render block in frames.
    pub max_block: u32,
    /// Decks, 1..=4.
    pub decks: u32,
    /// Pad slots (banks × 16).
    pub pads: u32,
    /// Sampler polyphony.
    pub pad_voices: u32,
    /// Command queue capacity.
    pub command_capacity: u32,
    /// `SSA_STRETCH_HIGH` or `SSA_STRETCH_ECONOMY`.
    pub stretch_quality: u32,
}

fn usize_or(v: u32, default: usize) -> usize {
    if v == 0 {
        default
    } else {
        usize::try_from(v).unwrap_or(default)
    }
}

impl SsaConfig {
    fn to_engine_config(self) -> FfiResult<EngineConfig> {
        let d = EngineConfig::default();
        let sample_rate = if self.sample_rate == 0 {
            engine::default_output_sample_rate().unwrap_or(d.sample_rate)
        } else {
            self.sample_rate
        };
        if !(8_000..=384_000).contains(&sample_rate) {
            return Err(FfiError::invalid(format!(
                "sample_rate {sample_rate} out of range"
            )));
        }
        let decks = usize_or(self.decks, d.decks);
        if decks > SSA_MAX_DECKS {
            return Err(FfiError::invalid(format!(
                "decks must be 1..={SSA_MAX_DECKS}"
            )));
        }
        let stretch_quality = match self.stretch_quality {
            SSA_STRETCH_HIGH => StretchQuality::High,
            SSA_STRETCH_ECONOMY => StretchQuality::Economy,
            q => return Err(FfiError::invalid(format!("unknown stretch_quality {q}"))),
        };
        Ok(EngineConfig {
            sample_rate,
            max_block: usize_or(self.max_block, d.max_block),
            decks,
            pads: usize_or(self.pads, d.pads),
            pad_voices: usize_or(self.pad_voices, d.pad_voices),
            command_capacity: usize_or(self.command_capacity, d.command_capacity),
            stretch_quality,
        })
    }
}

// ----- helpers ------------------------------------------------------------------------

/// # Safety
/// `p` is null or a pointer returned by [`ssa_engine_new`] and not yet freed.
unsafe fn engine_ref<'a>(p: *const SsaEngine) -> FfiResult<&'a SsaEngine> {
    // SAFETY: guaranteed by the caller (see above); null is checked.
    unsafe { p.as_ref() }.ok_or_else(|| FfiError::null("engine"))
}

/// # Safety
/// `p` is null or a valid NUL-terminated string for the duration of the call.
unsafe fn str_arg<'a>(p: *const c_char, what: &str) -> FfiResult<&'a str> {
    if p.is_null() {
        return Err(FfiError::null(what));
    }
    // SAFETY: non-null and NUL-terminated per the caller's contract.
    unsafe { CStr::from_ptr(p) }
        .to_str()
        .map_err(|_| FfiError::new(SSA_ERR_UTF8, format!("{what} is not UTF-8")))
}

fn at_frame(at: i64) -> Option<u64> {
    u64::try_from(at).ok()
}

fn deck_arg(engine: &SsaEngine, deck: u32) -> FfiResult<usize> {
    usize::try_from(deck)
        .ok()
        .filter(|&d| d < engine.shared.limits.decks)
        .ok_or_else(|| FfiError::invalid(format!("deck {deck} out of range")))
}

fn pad_arg(engine: &SsaEngine, pad: u32) -> FfiResult<usize> {
    usize::try_from(pad)
        .ok()
        .filter(|&p| p < engine.shared.limits.pads)
        .ok_or_else(|| FfiError::invalid(format!("pad {pad} out of range")))
}

fn finite(v: f64, what: &str) -> FfiResult<f64> {
    if v.is_finite() {
        Ok(v)
    } else {
        Err(FfiError::invalid(format!("{what} must be finite")))
    }
}

fn routing_arg(r: u32) -> FfiResult<CueRouting> {
    match r {
        SSA_ROUTING_MASTER_ONLY => Ok(CueRouting::MasterOnly),
        SSA_ROUTING_SPLIT_MONO => Ok(CueRouting::SplitMono),
        SSA_ROUTING_FOUR_CHANNEL => Ok(CueRouting::FourChannel),
        _ => Err(FfiError::invalid(format!("unknown routing {r}"))),
    }
}

// ----- library ------------------------------------------------------------------------

/// Crate version as a static NUL-terminated string.
#[unsafe(no_mangle)]
pub extern "C" fn ssa_version() -> *const c_char {
    concat!(env!("CARGO_PKG_VERSION"), "\0").as_ptr().cast()
}

/// ABI version of this header ([`SSA_ABI_VERSION`]).
#[unsafe(no_mangle)]
pub extern "C" fn ssa_abi_version() -> u32 {
    SSA_ABI_VERSION
}

/// Copies the last error message of the calling thread into `buf` (NUL-terminated,
/// truncated to `cap`). Returns the full message length in bytes (0 = no error).
/// `buf` may be null to query the length.
///
/// # Safety
/// `buf` is null or points to `cap` writable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_last_error(buf: *mut c_char, cap: usize) -> i32 {
    error::with_last_error(|msg| {
        if !buf.is_null() && cap > 0 {
            let n = msg.len().min(cap - 1);
            // SAFETY: `buf` has `cap` writable bytes (caller contract) and `n < cap`;
            // the source is a live `&str` that cannot overlap the caller's buffer.
            unsafe {
                std::ptr::copy_nonoverlapping(msg.as_ptr(), buf.cast::<u8>(), n);
                *buf.add(n) = 0;
            }
        }
        i32::try_from(msg.len()).unwrap_or(i32::MAX)
    })
}

/// Fills `out` with the default configuration (`sample_rate` = 0 = device default).
///
/// # Safety
/// `out` is null or points to a writable [`SsaConfig`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_config_default(out: *mut SsaConfig) -> i32 {
    guard(|| {
        // SAFETY: caller contract; null is checked.
        let out = unsafe { out.as_mut() }.ok_or_else(|| FfiError::null("out"))?;
        let d = EngineConfig::default();
        let u = |v: usize| u32::try_from(v).unwrap_or(u32::MAX);
        *out = SsaConfig {
            sample_rate: 0,
            max_block: u(d.max_block),
            decks: u(d.decks),
            pads: u(d.pads),
            pad_voices: u(d.pad_voices),
            command_capacity: u(d.command_capacity),
            stretch_quality: SSA_STRETCH_HIGH,
        };
        Ok(SSA_OK)
    })
}

/// Sample rate of the default output device, or 0 if it cannot be queried.
#[unsafe(no_mangle)]
pub extern "C" fn ssa_default_output_sample_rate() -> u32 {
    guard_value(0, || Ok(engine::default_output_sample_rate().unwrap_or(0)))
}

// ----- lifecycle ----------------------------------------------------------------------

/// Creates an engine (stopped). `config` may be null for defaults. Returns null on error.
///
/// # Safety
/// `config` is null or points to a valid [`SsaConfig`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_engine_new(config: *const SsaConfig) -> *mut SsaEngine {
    guard_value(std::ptr::null_mut(), || {
        // SAFETY: caller contract; null means defaults.
        let cfg = unsafe { config.as_ref() }.copied().unwrap_or_default();
        let engine = SsaEngine::new(cfg.to_engine_config()?);
        Ok(Box::into_raw(Box::new(engine)))
    })
}

/// Stops the output and frees the engine. Null is a no-op. Loader threads still running
/// finish on their own and drop their results.
///
/// # Safety
/// `engine` is null or was returned by [`ssa_engine_new`], is not used afterwards and no
/// other thread is inside an `ssa_*` call with it.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_engine_free(engine: *mut SsaEngine) {
    if engine.is_null() {
        return;
    }
    let _ = guard(|| {
        // SAFETY: pointer from `Box::into_raw` in `ssa_engine_new`, uniquely owned here.
        drop(unsafe { Box::from_raw(engine) });
        Ok(SSA_OK)
    });
}

/// Opens the output device and starts rendering.
/// `routing` = `SSA_ROUTING_*`, `buffer_frames` = 0 for the backend default,
/// `device_name` = null for the system default output.
///
/// # Safety
/// `engine` is valid (see [`ssa_engine_new`]); `device_name` is null or a NUL-terminated string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_engine_start(
    engine: *const SsaEngine,
    routing: u32,
    buffer_frames: u32,
    device_name: *const c_char,
) -> i32 {
    guard(|| {
        // SAFETY: caller contract.
        let e = unsafe { engine_ref(engine) }?;
        let routing = routing_arg(routing)?;
        let device = if device_name.is_null() {
            None
        } else {
            // SAFETY: non-null NUL-terminated string per contract.
            Some(unsafe { str_arg(device_name, "device_name") }?.to_owned())
        };
        e.start(
            routing,
            (buffer_frames > 0).then_some(buffer_frames),
            device,
        )?;
        Ok(SSA_OK)
    })
}

/// Stops the output (no-op when stopped). Loaded decks and pads are kept.
///
/// # Safety
/// `engine` is valid.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_engine_stop(engine: *const SsaEngine) -> i32 {
    guard(|| {
        // SAFETY: caller contract.
        unsafe { engine_ref(engine) }?.stop()?;
        Ok(SSA_OK)
    })
}

/// Describes the running output (or the requested routing when stopped).
///
/// # Safety
/// `engine` is valid; `out` points to a writable [`SsaOutputInfo`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_output_info(engine: *const SsaEngine, out: *mut SsaOutputInfo) -> i32 {
    guard(|| {
        // SAFETY: caller contract.
        let e = unsafe { engine_ref(engine) }?;
        // SAFETY: caller contract; null is checked.
        let out = unsafe { out.as_mut() }.ok_or_else(|| FfiError::null("out"))?;
        *out = e.output_info();
        Ok(SSA_OK)
    })
}

/// Renders `frames` frames on the calling thread while the output is stopped (tests,
/// offline bounce). Any of the four planar outputs may be null (discarded).
///
/// # Safety
/// `engine` is valid; each non-null buffer has `frames` writable floats and they do not overlap.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_engine_render(
    engine: *const SsaEngine,
    master_l: *mut f32,
    master_r: *mut f32,
    cue_l: *mut f32,
    cue_r: *mut f32,
    frames: usize,
) -> i32 {
    guard(|| {
        // SAFETY: caller contract.
        let e = unsafe { engine_ref(engine) }?;
        let slice = |p: *mut f32| {
            if p.is_null() {
                None
            } else {
                // SAFETY: non-null, `frames` writable floats, no overlap (caller contract).
                Some(unsafe { std::slice::from_raw_parts_mut(p, frames) })
            }
        };
        e.render_offline(
            frames,
            [slice(master_l), slice(master_r), slice(cue_l), slice(cue_r)],
        )?;
        Ok(SSA_OK)
    })
}

// ----- commands -----------------------------------------------------------------------

/// Parses and executes one JSON command on the calling (control) thread.
/// `at_frame` < 0 = as soon as possible, else the engine frame to apply it at
/// (see [`SsaSnapshot::frame`]). Returns `SSA_OK`, a job id (> 0) for `loadDeckFile` /
/// `loadPadFile` / `prepareInstruments`, or a negative error.
///
/// # Safety
/// `engine` is valid; `json` is a NUL-terminated UTF-8 string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_engine_command_json(
    engine: *const SsaEngine,
    json: *const c_char,
    at_frame: i64,
) -> i32 {
    guard(|| {
        // SAFETY: caller contract.
        let e = unsafe { engine_ref(engine) }?;
        // SAFETY: caller contract.
        let text = unsafe { str_arg(json, "json") }?;
        let action = command::parse(text)?.into_action(e.shared.limits)?;
        e.dispatch(action, self::at_frame(at_frame))
    })
}

fn send_one(e: &SsaEngine, cmd: Command, at: Option<u64>) -> FfiResult<i32> {
    e.shared.send_all(vec![cmd], at).map(|()| SSA_OK)
}

/// Fast path: platter rate while scratching (`-1.0` = backwards at normal speed).
///
/// # Safety
/// `engine` is valid.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_deck_scratch(engine: *const SsaEngine, deck: u32, rate: f64) -> i32 {
    guard(|| {
        // SAFETY: caller contract.
        let e = unsafe { engine_ref(engine) }?;
        let deck = deck_arg(e, deck)?;
        send_one(
            e,
            Command::Scratch {
                deck,
                rate: finite(rate, "rate")?,
            },
            None,
        )
    })
}

/// Fast path: platter displacement since the previous move, in seconds of audio; the rate
/// is derived from the time between calls (start with `scratchStart`).
///
/// # Safety
/// `engine` is valid.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_deck_scratch_move(
    engine: *const SsaEngine,
    deck: u32,
    delta_secs: f64,
) -> i32 {
    guard(|| {
        // SAFETY: caller contract.
        let e = unsafe { engine_ref(engine) }?;
        let deck = deck_arg(e, deck)?;
        e.scratch_move(deck, finite(delta_secs, "delta_secs")?)?;
        Ok(SSA_OK)
    })
}

/// Fast path: jog-wheel pitch bend (temporary rate offset, e.g. 0.04 = +4 %).
///
/// # Safety
/// `engine` is valid.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_deck_jog(engine: *const SsaEngine, deck: u32, bend: f64) -> i32 {
    guard(|| {
        // SAFETY: caller contract.
        let e = unsafe { engine_ref(engine) }?;
        let deck = deck_arg(e, deck)?;
        send_one(
            e,
            Command::Jog {
                deck,
                bend: finite(bend, "bend")?,
            },
            None,
        )
    })
}

/// Fast path: crossfader position `[-1, 1]`.
///
/// # Safety
/// `engine` is valid.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_mixer_crossfader(engine: *const SsaEngine, value: f32) -> i32 {
    guard(|| {
        // SAFETY: caller contract.
        let e = unsafe { engine_ref(engine) }?;
        let v = finite(f64::from(value), "value")?;
        #[expect(clippy::cast_possible_truncation, reason = "came from f32")]
        send_one(e, Command::SetCrossfader((v as f32).clamp(-1.0, 1.0)), None)
    })
}

/// Fast path: pad hit, velocity `0..1`, `at_frame` < 0 = asap.
///
/// # Safety
/// `engine` is valid.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_pad_on(
    engine: *const SsaEngine,
    pad: u32,
    velocity: f32,
    at_frame: i64,
) -> i32 {
    guard(|| {
        // SAFETY: caller contract.
        let e = unsafe { engine_ref(engine) }?;
        let pad = pad_arg(e, pad)?;
        if !velocity.is_finite() {
            return Err(FfiError::invalid("velocity must be finite"));
        }
        send_one(
            e,
            Command::PadOn {
                pad,
                velocity: velocity.clamp(0.0, 1.0),
            },
            self::at_frame(at_frame),
        )
    })
}

/// Fast path: pad release, `at_frame` < 0 = asap.
///
/// # Safety
/// `engine` is valid.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_pad_off(engine: *const SsaEngine, pad: u32, at_frame: i64) -> i32 {
    guard(|| {
        // SAFETY: caller contract.
        let e = unsafe { engine_ref(engine) }?;
        let pad = pad_arg(e, pad)?;
        send_one(e, Command::PadOff { pad }, self::at_frame(at_frame))
    })
}

// ----- loading ------------------------------------------------------------------------

/// Decodes `path` on a background thread and loads it into `deck`. `bpm` <= 0 = unknown
/// (analysed first when the `analysis` feature is on). Returns a job id (> 0); completion
/// arrives as a `deckLoaded` / `loadFailed` event (then `deckAnalysis`).
///
/// # Safety
/// `engine` is valid; `path` is a NUL-terminated UTF-8 path.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_deck_load_file(
    engine: *const SsaEngine,
    deck: u32,
    path: *const c_char,
    bpm: f64,
    first_beat_secs: f64,
) -> i32 {
    guard(|| {
        // SAFETY: caller contract.
        let e = unsafe { engine_ref(engine) }?;
        // SAFETY: caller contract.
        let path = unsafe { str_arg(path, "path") }?.to_owned();
        let deck = deck_arg(e, deck)?;
        e.dispatch(
            command::Action::LoadDeckFile {
                deck,
                path,
                bpm: finite(bpm, "bpm")?,
                first_beat_secs: finite(first_beat_secs, "first_beat_secs")?,
            },
            None,
        )
    })
}

/// Decodes `path` (shared between pads using the same file) and assigns the region
/// `[start_secs, end_secs)` to `pad`; `start_secs` < 0 = 0, `end_secs` <= start = end of
/// file. Returns a job id; completion arrives as `padLoaded` / `loadFailed`.
///
/// # Safety
/// `engine` is valid; `path` is a NUL-terminated UTF-8 path.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_pad_load_file(
    engine: *const SsaEngine,
    pad: u32,
    path: *const c_char,
    start_secs: f64,
    end_secs: f64,
) -> i32 {
    guard(|| {
        // SAFETY: caller contract.
        let e = unsafe { engine_ref(engine) }?;
        // SAFETY: caller contract.
        let path = unsafe { str_arg(path, "path") }?.to_owned();
        let pad = pad_arg(e, pad)?;
        e.dispatch(
            command::Action::LoadPadFile {
                pad,
                path,
                start_secs: finite(start_secs, "start_secs")?,
                end_secs: finite(end_secs, "end_secs")?,
            },
            None,
        )
    })
}

// ----- events & telemetry -------------------------------------------------------------

/// Moves pending events into `buf` as JSON lines (`\n`-terminated, NUL after the last).
/// Returns the bytes written (0 = none pending) or `SSA_ERR_BUFFER_TOO_SMALL` when the
/// next event alone does not fit (it stays queued).
///
/// # Safety
/// `engine` is valid; `buf` points to `cap` writable bytes.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_poll_events(
    engine: *const SsaEngine,
    buf: *mut c_char,
    cap: usize,
) -> i32 {
    guard(|| {
        // SAFETY: caller contract.
        let e = unsafe { engine_ref(engine) }?;
        if buf.is_null() {
            return Err(FfiError::null("buf"));
        }
        // SAFETY: non-null with `cap` writable bytes (caller contract).
        let bytes = unsafe { std::slice::from_raw_parts_mut(buf.cast::<u8>(), cap) };
        let n = e.shared.poll_events(bytes)?;
        Ok(i32::try_from(n).unwrap_or(i32::MAX))
    })
}

/// Fills `out` with the current telemetry (lock-free reads of the audio thread's atomics).
/// Also frees memory released by the audio thread.
///
/// # Safety
/// `engine` is valid; `out` points to a writable [`SsaSnapshot`].
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_snapshot(engine: *const SsaEngine, out: *mut SsaSnapshot) -> i32 {
    guard(|| {
        // SAFETY: caller contract.
        let e = unsafe { engine_ref(engine) }?;
        // SAFETY: caller contract; null is checked.
        let out = unsafe { out.as_mut() }.ok_or_else(|| FfiError::null("out"))?;
        e.snapshot(out);
        Ok(SSA_OK)
    })
}

/// Copies up to `cap` waveform peaks of `deck` for `band` (`SSA_BAND_*`) into `out` and the
/// bins-per-second rate into `rate_out` (both may be null). Returns the total number of
/// bins (0 = no analysis yet).
///
/// # Safety
/// `engine` is valid; `out` is null or has `cap` writable floats; `rate_out` is null or writable.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_deck_peaks(
    engine: *const SsaEngine,
    deck: u32,
    band: u32,
    out: *mut f32,
    cap: usize,
    rate_out: *mut f64,
) -> i32 {
    guard(|| {
        // SAFETY: caller contract.
        let e = unsafe { engine_ref(engine) }?;
        let deck = deck_arg(e, deck)?;
        let band = usize::try_from(band)
            .ok()
            .filter(|&b| b < 4)
            .ok_or_else(|| FfiError::invalid("band must be SSA_BAND_*"))?;
        let Some(peaks) = e.shared.deck_peaks(deck) else {
            return Ok(0);
        };
        let src = &peaks.bands[band];
        if !out.is_null() {
            let n = src.len().min(cap);
            // SAFETY: `out` has `cap` writable floats and `n <= cap`; `src` is our own Vec.
            unsafe { std::ptr::copy_nonoverlapping(src.as_ptr(), out, n) };
        }
        // SAFETY: caller contract; null is allowed.
        if let Some(r) = unsafe { rate_out.as_mut() } {
            *r = peaks.rate;
        }
        Ok(i32::try_from(src.len()).unwrap_or(i32::MAX))
    })
}

/// Frees objects released by the audio thread (also done on every command and snapshot).
/// Returns how many were freed.
///
/// # Safety
/// `engine` is valid.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_collect_garbage(engine: *const SsaEngine) -> i32 {
    guard(|| {
        // SAFETY: caller contract.
        let e = unsafe { engine_ref(engine) }?;
        Ok(i32::try_from(e.collect_garbage()).unwrap_or(i32::MAX))
    })
}

// ----- strings ------------------------------------------------------------------------

fn into_c_string(s: String) -> FfiResult<*mut c_char> {
    std::ffi::CString::new(s)
        .map(std::ffi::CString::into_raw)
        .map_err(|_| FfiError::new(SSA_ERR_UTF8, "string contains NUL"))
}

/// Frees a string returned by an `ssa_*` function. Null is a no-op.
///
/// # Safety
/// `s` is null or was returned by this library and is not used afterwards.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_string_free(s: *mut c_char) {
    if !s.is_null() {
        // SAFETY: allocated by `CString::into_raw` in this crate, freed once (caller contract).
        drop(unsafe { std::ffi::CString::from_raw(s) });
    }
}

// ----- live coding (ssa-pattern) ------------------------------------------------------

/// Checks a pattern document (`{"schema":1,"root":…}`): `SSA_OK` or `SSA_ERR_INVALID_JSON`
/// with the reason in [`ssa_last_error`].
///
/// # Safety
/// `ast_json` is a NUL-terminated UTF-8 string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_pattern_validate(ast_json: *const c_char) -> i32 {
    guard(|| {
        // SAFETY: caller contract.
        pattern::parse_doc(unsafe { str_arg(ast_json, "ast_json") }?)?;
        Ok(SSA_OK)
    })
}

/// Events of a pattern document in cycles `[begin, end)` as a JSON array; `begin`/`end`
/// are exact rationals (`"3/4"`, `"2"`, or decimals). Each hap:
/// `{"whole":{"begin":"0","end":"1/4"}|null,"part":{…},"value":{…},"locations":[{"start","end"}],"nodeIds":[…]}`.
/// `onsets_only` != 0 keeps only event starts (sorted). Returns an owned string (free with
/// [`ssa_string_free`]) or null on error.
///
/// # Safety
/// The three strings are NUL-terminated UTF-8.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_pattern_query(
    ast_json: *const c_char,
    begin: *const c_char,
    end: *const c_char,
    onsets_only: i32,
) -> *mut c_char {
    guard_value(std::ptr::null_mut(), || {
        // SAFETY: caller contract.
        let (doc, b, e) = unsafe {
            (
                str_arg(ast_json, "ast_json")?,
                str_arg(begin, "begin")?,
                str_arg(end, "end")?,
            )
        };
        into_c_string(pattern::query_json(doc, b, e, onsets_only != 0)?)
    })
}

/// Parses mini-notation. Returns `{"ok":true,"ast":<document>}` or
/// `{"ok":false,"error":{"message","span":{"start","end"},"line","col"}}` (owned string;
/// null only for a null/non-UTF-8 argument).
///
/// # Safety
/// `src` is a NUL-terminated UTF-8 string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_pattern_parse_mini(src: *const c_char) -> *mut c_char {
    guard_value(std::ptr::null_mut(), || {
        // SAFETY: caller contract.
        into_c_string(pattern::parse_mini_json(unsafe { str_arg(src, "src") }?)?)
    })
}

/// Prints a pattern document as Strudel-style code (owned string, null on error).
///
/// # Safety
/// `ast_json` is a NUL-terminated UTF-8 string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_pattern_print_code(ast_json: *const c_char) -> *mut c_char {
    guard_value(std::ptr::null_mut(), || {
        // SAFETY: caller contract.
        into_c_string(pattern::print_code_json(unsafe {
            str_arg(ast_json, "ast_json")
        }?)?)
    })
}

/// Plays a pattern document in `slot` (replacing what it plays at `quantize`:
/// `SSA_QUANTIZE_NOW` / `_CYCLE` / `_BAR` = 4 cycles). Output: `output` nodes, default
/// pads bank 0; sounds resolved through the bank's sound map.
///
/// # Safety
/// `engine` is valid; `ast_json` is a NUL-terminated UTF-8 string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_pattern_schedule(
    engine: *const SsaEngine,
    slot: u32,
    ast_json: *const c_char,
    quantize: u32,
) -> i32 {
    guard(|| {
        // SAFETY: caller contract.
        let e = unsafe { engine_ref(engine) }?;
        // SAFETY: caller contract.
        let p = pattern::parse_doc(unsafe { str_arg(ast_json, "ast_json") }?)?;
        let quantize = pattern::quantize_arg(quantize)?;
        e.dispatch(
            command::Action::PatternSchedule {
                slot,
                pattern: p,
                quantize,
                restart: false,
            },
            None,
        )
    })
}

/// Stops `slot` (no-op if idle).
///
/// # Safety
/// `engine` is valid.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_pattern_stop(engine: *const SsaEngine, slot: u32) -> i32 {
    guard(|| {
        // SAFETY: caller contract.
        unsafe { engine_ref(engine) }?.dispatch(command::Action::PatternStop(slot), None)
    })
}

/// Stops every slot.
///
/// # Safety
/// `engine` is valid.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_pattern_stop_all(engine: *const SsaEngine) -> i32 {
    guard(|| {
        // SAFETY: caller contract.
        unsafe { engine_ref(engine) }?.dispatch(command::Action::PatternStopAll, None)
    })
}

/// Sets the sound map of a pad bank from JSON `{"bd":0,"sd:2":5,…}` (pad index `0..16`).
///
/// # Safety
/// `engine` is valid; `map_json` is a NUL-terminated UTF-8 string.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_pattern_set_sound_map(
    engine: *const SsaEngine,
    bank: u32,
    map_json: *const c_char,
) -> i32 {
    guard(|| {
        // SAFETY: caller contract.
        let e = unsafe { engine_ref(engine) }?;
        // SAFETY: caller contract.
        let text = unsafe { str_arg(map_json, "map_json") }?;
        let map = serde_json::from_str(text).map_err(|err| {
            FfiError::new(SSA_ERR_INVALID_JSON, format!("invalid sound map: {err}"))
        })?;
        e.dispatch(command::Action::PatternSoundMap(bank, map), None)
    })
}

/// Pattern clock in cycles per second (the engine BPM follows: `bpm = cps * 240`).
///
/// # Safety
/// `engine` is valid.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_pattern_set_cps(engine: *const SsaEngine, cps: f64) -> i32 {
    guard(|| {
        // SAFETY: caller contract.
        let e = unsafe { engine_ref(engine) }?;
        e.dispatch(command::Action::PatternCps(finite(cps, "cps")?), None)
    })
}

/// Cycle position at the engine's current frame, or `-1.0` when no pattern plays.
///
/// # Safety
/// `engine` is valid.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_pattern_current_cycle(engine: *const SsaEngine) -> f64 {
    guard_value(-1.0, || {
        // SAFETY: caller contract.
        let e = unsafe { engine_ref(engine) }?;
        let frame = engine::lock(&e.shared.handle).snapshot().frame;
        Ok(pattern::PatternPlayer::current_cycle(&e.shared, frame).unwrap_or(-1.0))
    })
}

/// `on` != 0 (default): a control thread schedules every ~10 ms. Off: the caller drives
/// [`ssa_pattern_tick`] (tests, offline rendering).
///
/// # Safety
/// `engine` is valid.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_pattern_set_auto_tick(engine: *const SsaEngine, on: i32) -> i32 {
    guard(|| {
        // SAFETY: caller contract.
        let e = unsafe { engine_ref(engine) }?;
        e.shared
            .pattern_auto_tick
            .store(on != 0, std::sync::atomic::Ordering::Release);
        Ok(SSA_OK)
    })
}

/// Runs one scheduling pass now (events up to the engine frame + lookahead). Returns the
/// number of pad hits queued.
///
/// # Safety
/// `engine` is valid.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn ssa_pattern_tick(engine: *const SsaEngine) -> i32 {
    guard(|| {
        // SAFETY: caller contract.
        let e = unsafe { engine_ref(engine) }?;
        Ok(i32::try_from(pattern::PatternPlayer::tick(&e.shared)).unwrap_or(i32::MAX))
    })
}
