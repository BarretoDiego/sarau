use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::Path;

use ssa_dsp::AudioBuffer;

use crate::MediaError;

/// Sample encoding for [`write_wav`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum WavFormat {
    /// 16-bit integer PCM, TPDF-dithered.
    Pcm16,
    /// 24-bit integer PCM (rounded, not dithered).
    Pcm24,
    /// 32-bit IEEE float, written verbatim (NaN becomes 0, values are not clamped).
    Float32,
}

impl WavFormat {
    fn bytes_per_sample(self) -> u16 {
        match self {
            Self::Pcm16 => 2,
            Self::Pcm24 => 3,
            Self::Float32 => 4,
        }
    }
}

const WAVE_FORMAT_PCM: u16 = 1;
const WAVE_FORMAT_IEEE_FLOAT: u16 = 3;
const CHANNELS: u16 = 2;

/// Writes `buffer` as a stereo RIFF/WAVE file.
///
/// Integer formats clamp to full scale (`[-1, 1)`); `Pcm16` adds ±1 LSB TPDF dither.
/// The writer is deterministic (fixed dither seed), so identical renders give identical files.
///
/// # Errors
/// [`MediaError::InvalidInput`] for a zero sample rate, mismatched channel lengths or a
/// render larger than RIFF's 4 GiB limit; [`MediaError::Io`] on write failure.
pub fn write_wav(path: &Path, buffer: &AudioBuffer, format: WavFormat) -> Result<(), MediaError> {
    if buffer.sample_rate == 0 {
        return Err(MediaError::InvalidInput("sample rate is 0".into()));
    }
    if buffer.left.len() != buffer.right.len() {
        return Err(MediaError::InvalidInput("left/right lengths differ".into()));
    }
    let frames = buffer.left.len();
    let bps = format.bytes_per_sample();
    let block_align = CHANNELS * bps;
    let is_float = format == WavFormat::Float32;
    // Non-PCM formats carry an 18-byte fmt (with cbSize) and a fact chunk.
    let fmt_len: u32 = if is_float { 18 } else { 16 };
    let fact_len: u32 = if is_float { 12 } else { 0 };
    let data_len = (frames as u64) * u64::from(block_align);
    let riff_len = 4 + (8 + u64::from(fmt_len)) + u64::from(fact_len) + 8 + data_len;
    let (Ok(data_len), Ok(riff_len), Ok(frames_u32)) = (
        u32::try_from(data_len),
        u32::try_from(riff_len),
        u32::try_from(frames),
    ) else {
        return Err(MediaError::InvalidInput(
            "render exceeds the 4 GiB WAV limit".into(),
        ));
    };

    let mut w = BufWriter::new(File::create(path)?);
    w.write_all(b"RIFF")?;
    w.write_all(&riff_len.to_le_bytes())?;
    w.write_all(b"WAVE")?;

    w.write_all(b"fmt ")?;
    w.write_all(&fmt_len.to_le_bytes())?;
    let tag = if is_float {
        WAVE_FORMAT_IEEE_FLOAT
    } else {
        WAVE_FORMAT_PCM
    };
    w.write_all(&tag.to_le_bytes())?;
    w.write_all(&CHANNELS.to_le_bytes())?;
    w.write_all(&buffer.sample_rate.to_le_bytes())?;
    let byte_rate = buffer.sample_rate.saturating_mul(u32::from(block_align));
    w.write_all(&byte_rate.to_le_bytes())?;
    w.write_all(&block_align.to_le_bytes())?;
    w.write_all(&(bps * 8).to_le_bytes())?;
    if is_float {
        w.write_all(&0u16.to_le_bytes())?; // cbSize
        w.write_all(b"fact")?;
        w.write_all(&4u32.to_le_bytes())?;
        w.write_all(&frames_u32.to_le_bytes())?;
    }

    w.write_all(b"data")?;
    w.write_all(&data_len.to_le_bytes())?;
    let mut dither = Tpdf::new();
    for (&l, &r) in buffer.left.iter().zip(&buffer.right) {
        for s in [l, r] {
            match format {
                WavFormat::Pcm16 => w.write_all(&quantize_16(s, dither.next()).to_le_bytes())?,
                WavFormat::Pcm24 => w.write_all(&quantize_24(s).to_le_bytes()[..3])?,
                WavFormat::Float32 => {
                    let v = if s.is_nan() { 0.0 } else { s };
                    w.write_all(&v.to_le_bytes())?;
                }
            }
        }
    }
    w.flush()?;
    Ok(())
}

/// Sanitised input in `[-1, 1]` (NaN → 0).
fn clamp_unit(s: f32) -> f64 {
    if s.is_nan() {
        0.0
    } else {
        f64::from(s.clamp(-1.0, 1.0))
    }
}

/// Scale by 2^15 (the inverse of how decoders map i16 → f32), dither, round, clamp.
#[allow(clippy::cast_possible_truncation)] // clamped to the i16 range first
fn quantize_16(s: f32, dither_lsb: f64) -> i16 {
    let v = (clamp_unit(s) * 32_768.0 + dither_lsb).round();
    v.clamp(f64::from(i16::MIN), f64::from(i16::MAX)) as i16
}

#[allow(clippy::cast_possible_truncation)] // clamped to the 24-bit range first
fn quantize_24(s: f32) -> i32 {
    const MAX: f64 = 8_388_607.0;
    let v = (clamp_unit(s) * 8_388_608.0).round();
    v.clamp(-MAX - 1.0, MAX) as i32
}

/// Triangular-PDF dither in LSB units (range ±1), from a small xorshift PRNG.
struct Tpdf {
    state: u64,
}

impl Tpdf {
    fn new() -> Self {
        Self {
            state: 0x9E37_79B9_7F4A_7C15,
        }
    }

    fn uniform(&mut self) -> f64 {
        let mut x = self.state;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.state = x;
        // Top 53 bits → [0, 1).
        #[allow(clippy::cast_precision_loss)]
        let u = (x >> 11) as f64 / (1u64 << 53) as f64;
        u
    }

    fn next(&mut self) -> f64 {
        self.uniform() - self.uniform()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quantize_clamps_and_rounds() {
        assert_eq!(quantize_16(2.0, 0.0), i16::MAX);
        assert_eq!(quantize_16(-2.0, 0.0), i16::MIN);
        assert_eq!(quantize_16(f32::NAN, 0.0), 0);
        assert_eq!(quantize_24(1.0), 8_388_607);
        assert_eq!(quantize_24(-1.0), -8_388_608);
        assert_eq!(quantize_24(0.5), 4_194_304);
    }

    #[test]
    fn tpdf_stays_within_one_lsb_and_is_centred() {
        let mut d = Tpdf::new();
        let n = 100_000;
        let mut sum = 0.0;
        for _ in 0..n {
            let v = d.next();
            assert!((-1.0..=1.0).contains(&v));
            sum += v;
        }
        assert!((sum / f64::from(n)).abs() < 0.01);
    }
}
