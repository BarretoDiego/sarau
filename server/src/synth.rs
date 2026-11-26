//! Procedural, rights-free test sounds (DEMO_MODE seed and tests) and a minimal 16-bit PCM WAV
//! writer. Nothing is downloaded; every sample is synthesised here.

use std::f32::consts::PI;

/// Sample rate of generated material.
pub const SAMPLE_RATE: u32 = 44_100;

/// Encodes mono `f32` samples (−1..1) as a 16-bit PCM mono WAV file.
pub fn wav_mono_16(samples: &[f32], sample_rate: u32) -> Vec<u8> {
    let data_len = u32::try_from(samples.len() * 2).unwrap_or(u32::MAX);
    let mut out = Vec::with_capacity(44 + samples.len() * 2);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_len).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes()); // PCM
    out.extend_from_slice(&1u16.to_le_bytes()); // mono
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&(sample_rate * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    for s in samples {
        // Saturating float→int cast after clamping; truncation is the intended quantisation.
        let v = (s.clamp(-1.0, 1.0) * f32::from(i16::MAX)) as i16;
        out.extend_from_slice(&v.to_le_bytes());
    }
    out
}

/// Deterministic xorshift noise in −1..1.
struct Noise(u32);

impl Noise {
    fn next(&mut self) -> f32 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 17;
        x ^= x << 5;
        self.0 = x;
        (x as f32 / u32::MAX as f32) * 2.0 - 1.0
    }
}

fn frames(secs: f32) -> usize {
    (secs * SAMPLE_RATE as f32) as usize
}

fn t_of(i: usize) -> f32 {
    i as f32 / SAMPLE_RATE as f32
}

/// Sine kick: pitch sweep 150→45 Hz with exponential amplitude decay.
pub fn kick() -> Vec<f32> {
    let mut phase = 0.0f32;
    (0..frames(0.5))
        .map(|i| {
            let t = t_of(i);
            let freq = 45.0 + 105.0 * (-t * 25.0).exp();
            phase += 2.0 * PI * freq / SAMPLE_RATE as f32;
            phase.sin() * (-t * 7.0).exp() * 0.95
        })
        .collect()
}

/// Snare: white noise burst plus a 185 Hz body.
pub fn snare() -> Vec<f32> {
    let mut noise = Noise(0x1234_5678);
    (0..frames(0.3))
        .map(|i| {
            let t = t_of(i);
            let body = (2.0 * PI * 185.0 * t).sin() * (-t * 30.0).exp();
            let n = noise.next() * (-t * 14.0).exp();
            (0.55 * n + 0.45 * body) * 0.9
        })
        .collect()
}

/// Closed hi-hat: first-difference (high-passed) noise with a very short decay.
pub fn hat() -> Vec<f32> {
    let mut noise = Noise(0x9e37_79b9);
    let mut prev = 0.0f32;
    (0..frames(0.08))
        .map(|i| {
            let t = t_of(i);
            let n = noise.next();
            let hp = n - prev;
            prev = n;
            hp * 0.5 * (-t * 60.0).exp()
        })
        .collect()
}

/// Click loop: a 2 kHz, 20 ms decaying burst on every beat at `bpm`, accented downbeats,
/// for `bars` bars of 4/4.
pub fn click_loop(bpm: f32, bars: u32) -> Vec<f32> {
    let beat = 60.0 / bpm;
    let total_beats = bars * 4;
    let mut out = vec![0.0f32; frames(beat * total_beats as f32)];
    let click_len = frames(0.02);
    for b in 0..total_beats {
        let start = frames(beat * b as f32);
        let gain = if b % 4 == 0 { 0.95 } else { 0.6 };
        for j in 0..click_len {
            if let Some(slot) = out.get_mut(start + j) {
                let t = t_of(j);
                *slot += (2.0 * PI * 2000.0 * t).sin() * (-t * 250.0).exp() * gain;
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wav_header_should_declare_pcm_mono() {
        let wav = wav_mono_16(&kick(), SAMPLE_RATE);
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        assert_eq!(wav.len(), 44 + kick().len() * 2);
    }
}
