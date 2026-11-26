//! Deterministic synthetic signals for the unit tests.

use std::f64::consts::PI;

/// xorshift64* PRNG (no dev-dependency needed).
pub(crate) struct Rng(u64);

impl Rng {
    pub(crate) fn new(seed: u64) -> Self {
        Self(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1)
    }

    /// Uniform in `[-1, 1)`.
    pub(crate) fn next_f32(&mut self) -> f32 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        let v = self.0.wrapping_mul(0x2545_F491_4F6C_DD1D) >> 40;
        (v as f32 / (1u64 << 24) as f32) * 2.0 - 1.0
    }
}

/// Electronic kick: pitch sweep 160 → 50 Hz, ~70 ms decay, short click.
pub(crate) fn kick(sr: u32) -> Vec<f32> {
    let sr = f64::from(sr);
    let n = (0.25 * sr) as usize;
    let mut phase = 0.0;
    (0..n)
        .map(|i| {
            let t = i as f64 / sr;
            let f = 50.0 + 110.0 * (-t / 0.03).exp();
            phase += 2.0 * PI * f / sr;
            let body = phase.sin() * (-t / 0.07).exp();
            let click = if t < 0.002 {
                0.5 * (1.0 - t / 0.002)
            } else {
                0.0
            };
            (body + click) as f32
        })
        .collect()
}

/// Closed hi-hat: high-passed noise, 15 ms decay.
pub(crate) fn hat(sr: u32, rng: &mut Rng) -> Vec<f32> {
    let srf = f64::from(sr);
    let n = (0.06 * srf) as usize;
    let mut prev = 0f32;
    (0..n)
        .map(|i| {
            let w = rng.next_f32();
            let hp = w - prev;
            prev = w;
            hp * (-(i as f64) / srf / 0.015).exp() as f32 * 0.5
        })
        .collect()
}

/// Snare: 190 Hz tone plus noise, 80 ms decay.
pub(crate) fn snare(sr: u32, rng: &mut Rng) -> Vec<f32> {
    let srf = f64::from(sr);
    let n = (0.2 * srf) as usize;
    (0..n)
        .map(|i| {
            let t = i as f64 / srf;
            let env = (-t / 0.08).exp();
            ((2.0 * PI * 190.0 * t).sin() * 0.5 * env) as f32 + rng.next_f32() * 0.5 * env as f32
        })
        .collect()
}

/// Adds `src * gain` into `dst` starting at `start` (clipped to `dst`).
pub(crate) fn mix_at(dst: &mut [f32], src: &[f32], start: usize, gain: f32) {
    if start >= dst.len() {
        return;
    }
    for (d, s) in dst[start..].iter_mut().zip(src) {
        *d += s * gain;
    }
}

/// Options for [`drum_track`].
pub(crate) struct DrumTrack {
    pub bpm: f64,
    pub secs: f64,
    pub offset: f64,
    /// Accent (+6 dB) on beat 1 of each bar, all other kicks at -6 dB.
    pub accent_downbeat: bool,
    pub offbeat_hats: bool,
    /// White noise level in dBFS (`None` = no noise).
    pub noise_db: Option<f32>,
    /// Uniform random timing error of each kick (human drummer), in seconds.
    pub jitter_secs: f64,
}

impl DrumTrack {
    pub(crate) fn new(bpm: f64, secs: f64) -> Self {
        Self {
            bpm,
            secs,
            offset: 0.0,
            accent_downbeat: false,
            offbeat_hats: false,
            noise_db: None,
            jitter_secs: 0.0,
        }
    }

    /// Renders the track; also returns the exact kick times (seconds).
    pub(crate) fn render(&self, sr: u32) -> (Vec<f32>, Vec<f64>) {
        let srf = f64::from(sr);
        let len = (self.secs * srf) as usize;
        let mut x = vec![0f32; len];
        let mut rng = Rng::new(42);
        let k = kick(sr);
        let period = 60.0 / self.bpm;
        let mut times = Vec::new();
        let mut i = 0usize;
        loop {
            let t = self.offset + i as f64 * period;
            let t = if i == 0 {
                t
            } else {
                t + f64::from(rng.next_f32()) * self.jitter_secs
            };
            if t >= self.secs {
                break;
            }
            let s = (t * srf).round() as usize;
            let gain = if self.accent_downbeat {
                if i % 4 == 0 { 0.9 } else { 0.45 }
            } else {
                0.8
            };
            mix_at(&mut x, &k, s, gain);
            times.push(t);
            if self.offbeat_hats {
                let h = hat(sr, &mut rng);
                mix_at(&mut x, &h, ((t + period / 2.0) * srf).round() as usize, 0.4);
            }
            i += 1;
        }
        if let Some(db) = self.noise_db {
            let g = 10f32.powf(db / 20.0);
            for v in &mut x {
                *v += rng.next_f32() * g;
            }
        }
        (x, times)
    }
}

/// Harmonic tone (6 partials, 1/h rolloff) for MIDI note `midi` with A4 = `a4` Hz.
pub(crate) fn add_note(
    dst: &mut [f32],
    sr: u32,
    start: usize,
    len: usize,
    midi: u8,
    a4: f64,
    amp: f32,
) {
    let srf = f64::from(sr);
    let f0 = a4 * 2f64.powf((f64::from(midi) - 69.0) / 12.0);
    let end = (start + len).min(dst.len());
    for (i, d) in dst[start..end].iter_mut().enumerate() {
        let t = i as f64 / srf;
        let env = (t / 0.01).min(1.0) * (-t / 1.5).exp();
        let mut v = 0.0;
        for h in 1..=6 {
            let fh = f0 * h as f64;
            if fh < srf / 2.0 {
                v += (2.0 * PI * fh * t).sin() / h as f64;
            }
        }
        *d += (v * env) as f32 * amp;
    }
}

/// Renders a chord progression, each chord `secs_each` long, repeated `repeats` times.
pub(crate) fn progression(
    sr: u32,
    chords: &[&[u8]],
    secs_each: f64,
    repeats: usize,
    a4: f64,
) -> Vec<f32> {
    let seg = (secs_each * f64::from(sr)) as usize;
    let mut x = vec![0f32; seg * chords.len() * repeats];
    for r in 0..repeats {
        for (c, notes) in chords.iter().enumerate() {
            let start = (r * chords.len() + c) * seg;
            for &m in *notes {
                add_note(&mut x, sr, start, seg, m, a4, 0.12);
            }
        }
    }
    x
}
