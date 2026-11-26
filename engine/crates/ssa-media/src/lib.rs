//! Media decoding and WAV writing for the Sarau audio engine.
//!
//! - [`decode_file`] / [`decode_bytes`] decode a whole file (FLAC, WAV, MP3, Ogg Vorbis)
//!   into an [`ssa_dsp::AudioBuffer`] (planar stereo `f32`, mono duplicated, >2 channels keep
//!   the first two).
//! - [`StreamingDecoder`] yields the same samples in chunks, so a DJ deck can start playing
//!   while the rest of the track is still decoding (see `docs/creative/dj.md` §2.5).
//! - [`write_wav`] is a small hand-written RIFF writer used for renders and bounces.
//!
//! Nothing here is realtime-safe: decoding runs on disk/analysis threads, never in the
//! device callback.

mod decode;
mod error;
mod wav;

pub use decode::{Chunk, StreamingDecoder, decode_bytes, decode_file};
pub use error::MediaError;
pub use wav::{WavFormat, WavStreamWriter, write_wav};
