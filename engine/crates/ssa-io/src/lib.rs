//! Audio device output for Sarau.
//!
//! The realtime engine implements [`AudioRenderer`] and renders planar master and cue buses
//! into an [`OutputBlock`]. This crate owns the device (desktop backend via `cpal`), the
//! scratch buffers and the channel routing ([`CueRouting`], see `docs/creative/dj.md` §2.7):
//!
//! - [`interleave_block`] maps the four planar buses onto the device's interleaved channels.
//! - [`RenderDriver`] is the allocation-free core of the device callback: it drives the
//!   renderer in chunks of at most `max_frames` and converts to the device sample format.
//! - [`start_output`] opens a device and returns an [`OutputStream`] that keeps it running.

mod device;
mod driver;
mod routing;

pub use device::{
    IoError, OutputConfig, OutputInfo, OutputStream, list_output_devices, start_output,
};
pub use driver::{DEFAULT_MAX_FRAMES, RenderDriver};
pub use routing::{CueRouting, OutputBlock, interleave_block};

/// The engine side of the device callback.
///
/// `render` runs on the realtime audio thread: no allocation, locks, logging or I/O
/// (`docs/creative/audio-engine.md` §3.2).
pub trait AudioRenderer: Send + 'static {
    /// Fills `out` (all four buffers are zeroed and have the same length, at most the
    /// `max_frames` given to [`AudioRenderer::prepare`]).
    fn render(&mut self, out: &mut OutputBlock<'_>);

    /// Called once, off the audio thread, before the stream starts.
    fn prepare(&mut self, sample_rate: u32, max_frames: usize) {
        let _ = (sample_rate, max_frames);
    }
}
