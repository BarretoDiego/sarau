//! Round-trip and decode tests for `ssa-media`.
#![allow(clippy::unwrap_used, clippy::expect_used, missing_docs)]

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};

use ssa_dsp::AudioBuffer;
use ssa_media::{MediaError, StreamingDecoder, WavFormat, decode_bytes, decode_file, write_wav};

/// Temp file removed on drop.
struct TempPath(PathBuf);

impl TempPath {
    fn new(tag: &str) -> Self {
        static COUNTER: AtomicU32 = AtomicU32::new(0);
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let name = format!("ssa-media-{tag}-{}-{n}.wav", std::process::id());
        Self(std::env::temp_dir().join(name))
    }
}

impl Drop for TempPath {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn test_signal(rate: u32, frames: usize) -> AudioBuffer {
    let mut left = Vec::with_capacity(frames);
    let mut right = Vec::with_capacity(frames);
    for i in 0..frames {
        let t = i as f32 / rate as f32;
        left.push(0.8 * (std::f32::consts::TAU * 440.0 * t).sin());
        right.push(0.5 * (std::f32::consts::TAU * 1000.0 * t).cos());
    }
    // A few edge values: full scale, clipping, silence.
    left[0] = 1.0;
    right[0] = -1.0;
    left[1] = 1.5;
    right[1] = -3.0;
    left[2] = 0.0;
    AudioBuffer::from_stereo(rate, left, right)
}

fn assert_close(expected: &[f32], actual: &[f32], tol: f32) {
    assert_eq!(expected.len(), actual.len());
    for (i, (e, a)) in expected.iter().zip(actual).enumerate() {
        let e = e.clamp(-1.0, 1.0);
        assert!(
            (e - a).abs() <= tol,
            "sample {i}: expected {e}, got {a} (tol {tol})"
        );
    }
}

fn roundtrip(format: WavFormat, tol: f32) {
    let src = test_signal(48_000, 10_000);
    let tmp = TempPath::new("rt");
    write_wav(&tmp.0, &src, format).unwrap();
    let out = decode_file(&tmp.0).unwrap();
    assert_eq!(out.sample_rate, 48_000);
    assert_close(&src.left, &out.left, tol);
    assert_close(&src.right, &out.right, tol);
}

#[test]
fn float32_roundtrip_is_exact() {
    let src = AudioBuffer::from_stereo(
        44_100,
        vec![0.25, -0.75, 1.5, 1e-9],
        vec![0.0, 0.1, -2.0, 0.333],
    );
    let tmp = TempPath::new("f32");
    write_wav(&tmp.0, &src, WavFormat::Float32).unwrap();
    let out = decode_file(&tmp.0).unwrap();
    assert_eq!(
        out, src,
        "float WAV must round-trip bit-exactly (no clamping)"
    );
}

#[test]
fn pcm16_roundtrip_within_dither_and_quantisation() {
    // ±1 LSB TPDF dither + 0.5 LSB rounding.
    roundtrip(WavFormat::Pcm16, 1.5 / 32_768.0 + 1e-7);
}

#[test]
fn pcm24_roundtrip_within_quantisation() {
    roundtrip(WavFormat::Pcm24, 0.5 / 8_388_608.0 + 1e-7);
}

#[test]
fn write_rejects_invalid_buffers() {
    let tmp = TempPath::new("bad");
    let zero_rate = AudioBuffer {
        sample_rate: 0,
        left: vec![0.0],
        right: vec![0.0],
    };
    assert!(matches!(
        write_wav(&tmp.0, &zero_rate, WavFormat::Pcm16),
        Err(MediaError::InvalidInput(_))
    ));
    let mismatched = AudioBuffer {
        sample_rate: 48_000,
        left: vec![0.0; 2],
        right: vec![0.0],
    };
    assert!(matches!(
        write_wav(&tmp.0, &mismatched, WavFormat::Pcm16),
        Err(MediaError::InvalidInput(_))
    ));
}

/// Minimal mono 16-bit WAV, written by hand (our writer is always stereo).
fn mono_wav_bytes(rate: u32, samples: &[i16]) -> Vec<u8> {
    let data_len = (samples.len() * 2) as u32;
    let mut b = Vec::new();
    b.extend_from_slice(b"RIFF");
    b.extend_from_slice(&(36 + data_len).to_le_bytes());
    b.extend_from_slice(b"WAVEfmt ");
    b.extend_from_slice(&16u32.to_le_bytes());
    b.extend_from_slice(&1u16.to_le_bytes());
    b.extend_from_slice(&1u16.to_le_bytes());
    b.extend_from_slice(&rate.to_le_bytes());
    b.extend_from_slice(&(rate * 2).to_le_bytes());
    b.extend_from_slice(&2u16.to_le_bytes());
    b.extend_from_slice(&16u16.to_le_bytes());
    b.extend_from_slice(b"data");
    b.extend_from_slice(&data_len.to_le_bytes());
    for s in samples {
        b.extend_from_slice(&s.to_le_bytes());
    }
    b
}

#[test]
fn mono_wav_is_duplicated_to_both_channels() {
    let samples: Vec<i16> = (0..5000)
        .map(|i| ((i * 37) % 65_536 - 32_768) as i16)
        .collect();
    let bytes = mono_wav_bytes(22_050, &samples);

    let from_bytes = decode_bytes(bytes.clone(), Some("wav")).unwrap();
    assert_eq!(from_bytes.sample_rate, 22_050);
    assert_eq!(from_bytes.frames(), samples.len());
    assert_eq!(from_bytes.left, from_bytes.right);
    for (s, l) in samples.iter().zip(&from_bytes.left) {
        assert!((f32::from(*s) / 32_768.0 - l).abs() < 1e-6);
    }

    // Same through the file path.
    let tmp = TempPath::new("mono");
    std::fs::write(&tmp.0, &bytes).unwrap();
    assert_eq!(decode_file(&tmp.0).unwrap(), from_bytes);
}

#[test]
fn streaming_chunks_concatenate_to_decode_file() {
    let src = test_signal(44_100, 30_001);
    let tmp = TempPath::new("stream");
    write_wav(&tmp.0, &src, WavFormat::Pcm24).unwrap();

    let whole = decode_file(&tmp.0).unwrap();
    let mut dec = StreamingDecoder::open(&tmp.0).unwrap();
    assert_eq!(dec.sample_rate(), 44_100);
    assert_eq!(dec.total_frames(), Some(30_001));

    let (mut left, mut right) = (Vec::new(), Vec::new());
    let mut chunks = 0;
    while let Some(chunk) = dec.next_chunk() {
        let (l, r) = chunk.unwrap();
        assert_eq!(l.len(), r.len());
        assert!(!l.is_empty());
        left.extend(l);
        right.extend(r);
        chunks += 1;
    }
    assert!(chunks > 1, "expected several chunks, got {chunks}");
    assert!(dec.next_chunk().is_none(), "stays finished");
    assert_eq!(left, whole.left);
    assert_eq!(right, whole.right);
}

#[test]
fn garbage_bytes_are_rejected() {
    let garbage: Vec<u8> = (0..4096u32)
        .map(|i| (i.wrapping_mul(2_654_435_761) >> 13) as u8)
        .collect();
    assert!(decode_bytes(garbage, None).is_err());
    assert!(decode_bytes(Vec::new(), Some("flac")).is_err());
}

#[test]
fn missing_file_is_io_error() {
    let r = decode_file(Path::new("/nonexistent/ssa-media/nothing.flac"));
    assert!(matches!(r, Err(MediaError::Io(_))));
}

/// Fixture: 0.5 s, 44.1 kHz, 16-bit stereo, L = 440 Hz sine, R = 660 Hz sine, amplitude 0.5.
/// Generated once with `sox -n -b 16 -r 44100 -c 2 sine.wav synth 0.5 sine 440 sine 660 vol 0.5`
/// and `flac -8` (tools used only to create the file; nothing links against them).
fn flac_fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("testdata/sine_440_660_stereo.flac")
}

/// Frequency estimate from rising zero crossings.
fn estimate_hz(x: &[f32], rate: u32) -> f32 {
    let crossings = x.windows(2).filter(|w| w[0] < 0.0 && w[1] >= 0.0).count();
    crossings as f32 * rate as f32 / x.len() as f32
}

#[test]
fn flac_fixture_decodes() {
    let buf = decode_file(&flac_fixture()).unwrap();
    assert_eq!(buf.sample_rate, 44_100);
    assert_eq!(buf.frames(), 22_050);
    let peak_l = buf.left.iter().fold(0.0f32, |m, s| m.max(s.abs()));
    assert!((peak_l - 0.5).abs() < 0.01, "peak {peak_l}");
    assert!((estimate_hz(&buf.left, 44_100) - 440.0).abs() < 5.0);
    assert!((estimate_hz(&buf.right, 44_100) - 660.0).abs() < 5.0);

    // Bytes path and streaming path agree with the file path.
    let bytes = std::fs::read(flac_fixture()).unwrap();
    assert_eq!(decode_bytes(bytes, Some("flac")).unwrap(), buf);
    let mut dec = StreamingDecoder::open(&flac_fixture()).unwrap();
    assert_eq!(dec.total_frames(), Some(22_050));
    let mut left = Vec::new();
    while let Some(c) = dec.next_chunk() {
        left.extend(c.unwrap().0);
    }
    assert_eq!(left, buf.left);
}

/// Same signal as [`flac_fixture`] in an MP4 container (what OpenSubsonic servers such as the
/// Vitrola serve for iTunes/Apple Music libraries). Generated once from the FLAC fixture with
/// `ffmpeg -i sine_440_660_stereo.flac -c:a aac -b:a 64k sine_440_660_stereo_aac.m4a` and
/// `ffmpeg -i sine_440_660_stereo.flac -c:a alac sine_440_660_stereo_alac.m4a`.
fn m4a_fixture(codec: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("testdata/sine_440_660_stereo_{codec}.m4a"))
}

#[test]
fn alac_m4a_fixture_decodes_losslessly() {
    let flac = decode_file(&flac_fixture()).unwrap();
    let alac = decode_file(&m4a_fixture("alac")).unwrap();
    assert_eq!(alac.sample_rate, 44_100);
    // ALAC is lossless: same frames, same samples as the FLAC source.
    assert_eq!(alac, flac);
    let bytes = std::fs::read(m4a_fixture("alac")).unwrap();
    assert_eq!(decode_bytes(bytes, Some("m4a")).unwrap(), flac);
}

#[test]
fn aac_m4a_fixture_decodes() {
    let buf = decode_file(&m4a_fixture("aac")).unwrap();
    assert_eq!(buf.sample_rate, 44_100);
    // AAC frames are 1024 samples (+ encoder priming): length within a couple of frames.
    let frames = buf.frames() as i64;
    assert!((frames - 22_050).abs() <= 3 * 1024, "frames {frames}");
    // Skip the priming/fade-in edges before measuring.
    let mid = |x: &[f32]| x[4096..x.len() - 4096].to_vec();
    assert!((estimate_hz(&mid(&buf.left), 44_100) - 440.0).abs() < 10.0);
    assert!((estimate_hz(&mid(&buf.right), 44_100) - 660.0).abs() < 10.0);
    let peak_l = mid(&buf.left).iter().fold(0.0f32, |m, s| m.max(s.abs()));
    // Lossy at 64 kb/s: ffmpeg's own decoder reports the same ~-4.2 dBFS peak for this file.
    assert!((peak_l - 0.5).abs() < 0.15, "peak {peak_l}");

    // Bytes without a hint (sniffed) and streaming agree with the file path.
    let bytes = std::fs::read(m4a_fixture("aac")).unwrap();
    assert_eq!(decode_bytes(bytes, None).unwrap(), buf);
    let mut dec = StreamingDecoder::open(&m4a_fixture("aac")).unwrap();
    let mut left = Vec::new();
    while let Some(c) = dec.next_chunk() {
        left.extend(c.unwrap().0);
    }
    assert_eq!(left, buf.left);
}
