use std::fs::{File, OpenOptions};
use std::io::{BufWriter, Seek, SeekFrom, Write};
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

/// Size of the canonical 44-byte PCM header [`WavStreamWriter`] writes.
const STREAM_HEADER_LEN: u64 = 44;
const STREAM_BLOCK_ALIGN: u16 = CHANNELS * 3;

/// Incremental stereo 24-bit PCM WAV writer for long recordings.
///
/// The RIFF/data sizes are written as 0 at creation and patched by [`Self::sync`] and
/// [`Self::finish`], so a file whose writer was synced recently is valid even if the process
/// dies afterwards (only the unsynced tail is lost to readers that trust the header).
#[derive(Debug)]
pub struct WavStreamWriter {
    file: BufWriter<File>,
    frames: u64,
}

impl WavStreamWriter {
    /// Most frames a RIFF file can hold at this format (data chunk ≤ 4 GiB).
    pub const MAX_FRAMES: u64 = (u32::MAX as u64 - STREAM_HEADER_LEN) / STREAM_BLOCK_ALIGN as u64;

    /// Creates `path` and writes the header. Never overwrites: an existing file is an error, so
    /// a new take can't truncate an earlier one that happens to have the same name.
    ///
    /// # Errors
    /// [`MediaError::InvalidInput`] for a zero sample rate, [`MediaError::Io`] on failure
    /// (`AlreadyExists` when `path` exists).
    pub fn create(path: &Path, sample_rate: u32) -> Result<Self, MediaError> {
        if sample_rate == 0 {
            return Err(MediaError::InvalidInput("sample rate is 0".into()));
        }
        let file = OpenOptions::new().write(true).create_new(true).open(path)?;
        let mut file = BufWriter::with_capacity(1 << 16, file);
        file.write_all(b"RIFF")?;
        file.write_all(&0u32.to_le_bytes())?;
        file.write_all(b"WAVE")?;
        file.write_all(b"fmt ")?;
        file.write_all(&16u32.to_le_bytes())?;
        file.write_all(&WAVE_FORMAT_PCM.to_le_bytes())?;
        file.write_all(&CHANNELS.to_le_bytes())?;
        file.write_all(&sample_rate.to_le_bytes())?;
        let byte_rate = sample_rate.saturating_mul(u32::from(STREAM_BLOCK_ALIGN));
        file.write_all(&byte_rate.to_le_bytes())?;
        file.write_all(&STREAM_BLOCK_ALIGN.to_le_bytes())?;
        file.write_all(&24u16.to_le_bytes())?;
        file.write_all(b"data")?;
        file.write_all(&0u32.to_le_bytes())?;
        Ok(Self { file, frames: 0 })
    }

    /// Frames written so far.
    #[must_use]
    pub fn frames(&self) -> u64 {
        self.frames
    }

    /// File size once synced (header + data).
    #[must_use]
    pub fn bytes(&self) -> u64 {
        STREAM_HEADER_LEN + self.frames * u64::from(STREAM_BLOCK_ALIGN)
    }

    /// Appends interleaved `L R L R …` samples (an odd trailing sample is ignored).
    ///
    /// # Errors
    /// [`MediaError::InvalidInput`] when the file would pass [`Self::MAX_FRAMES`] (nothing
    /// is written then), [`MediaError::Io`] on failure.
    pub fn write_interleaved(&mut self, samples: &[f32]) -> Result<(), MediaError> {
        let frames = (samples.len() / 2) as u64;
        if self.frames + frames > Self::MAX_FRAMES {
            return Err(MediaError::InvalidInput(
                "recording reached the 4 GiB WAV limit".into(),
            ));
        }
        for &s in &samples[..samples.len() - samples.len() % 2] {
            self.file.write_all(&quantize_24(s).to_le_bytes()[..3])?;
        }
        self.frames += frames;
        Ok(())
    }

    /// Flushes and patches the header sizes, keeping the write position at the end.
    ///
    /// # Errors
    /// [`MediaError::Io`] on failure.
    pub fn sync(&mut self) -> Result<(), MediaError> {
        self.file.flush()?;
        let data = self.frames * u64::from(STREAM_BLOCK_ALIGN);
        // Bounded by MAX_FRAMES, so both fit in u32.
        let data_len = u32::try_from(data).unwrap_or(u32::MAX);
        let riff_len = u32::try_from(data + STREAM_HEADER_LEN - 8).unwrap_or(u32::MAX);
        let f = self.file.get_mut();
        f.seek(SeekFrom::Start(4))?;
        f.write_all(&riff_len.to_le_bytes())?;
        f.seek(SeekFrom::Start(40))?;
        f.write_all(&data_len.to_le_bytes())?;
        f.seek(SeekFrom::End(0))?;
        Ok(())
    }

    /// Final header patch, flush to disk; returns the file size in bytes.
    ///
    /// # Errors
    /// [`MediaError::Io`] on failure.
    pub fn finish(mut self) -> Result<u64, MediaError> {
        self.sync()?;
        self.file.get_ref().sync_all()?;
        Ok(self.bytes())
    }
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
    #[expect(clippy::unwrap_used, reason = "test")]
    fn stream_writer_round_trips_and_patches_the_header() {
        let dir = std::env::temp_dir().join(format!("ssa-wav-stream-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("rec.wav");
        std::fs::remove_file(&path).ok();
        let mut w = WavStreamWriter::create(&path, 44_100).unwrap();
        let samples: Vec<f32> = (0..2_000)
            .map(|i| ((i as f32) * 0.01).sin() * 0.7)
            .collect();
        w.write_interleaved(&samples[..1_000]).unwrap();
        w.sync().unwrap();
        w.write_interleaved(&samples[1_000..]).unwrap();
        let bytes = w.finish().unwrap();
        assert_eq!(bytes, std::fs::metadata(&path).unwrap().len());
        let decoded = crate::decode_file(&path).unwrap();
        assert_eq!((decoded.sample_rate, decoded.frames()), (44_100, 1_000));
        for (i, (l, r)) in decoded.left.iter().zip(&decoded.right).enumerate() {
            assert!((l - samples[2 * i]).abs() < 2e-7 && (r - samples[2 * i + 1]).abs() < 2e-7);
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    #[expect(clippy::unwrap_used, reason = "test")]
    fn stream_writer_never_overwrites_an_existing_file() {
        let dir = std::env::temp_dir().join(format!("ssa-wav-exists-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("take.wav");
        std::fs::write(&path, b"earlier take").unwrap();
        let err = WavStreamWriter::create(&path, 48_000).unwrap_err();
        assert!(
            matches!(&err, MediaError::Io(e) if e.kind() == std::io::ErrorKind::AlreadyExists),
            "{err:?}"
        );
        assert_eq!(std::fs::read(&path).unwrap(), b"earlier take");
        std::fs::remove_dir_all(&dir).ok();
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
