//! Offline DSP-load benchmark (ignored by default; run in release):
//!
//! ```sh
//! cargo test --release -p ssa-core --test dsp_load -- --ignored --nocapture
//! ```
//!
//! Two keylocked decks in SYNC at 48 kHz / 256-frame blocks (the case where the council saw xruns
//! climb on the emulator), once per stretch preset. Prints the mean, p99 and max block cost as a
//! fraction of the block budget (1.0 = 100 % of the real-time deadline), plus the engine's own
//! `dsp_load` telemetry for the last block.

#![expect(clippy::unwrap_used, reason = "benchmark")]

use std::sync::Arc;
use std::time::Instant;

use ssa_core::{BeatInfo, Command, EngineConfig, StretchQuality, create_engine};
use ssa_dsp::AudioBuffer;

const SR: u32 = 48_000;
const BLOCK: usize = 256;

/// Broadband material (harmonics + noise-like partials) so the stretcher does real work.
fn music(sr: u32, secs: f64, seed: f32) -> AudioBuffer {
    let frames = (secs * f64::from(sr)) as usize;
    let mut l = Vec::with_capacity(frames);
    let mut r = Vec::with_capacity(frames);
    for i in 0..frames {
        let t = i as f32 / sr as f32;
        let mut x = 0.0;
        for h in 1..12 {
            let f = 110.0 * seed * h as f32;
            x += (std::f32::consts::TAU * f * t).sin() / h as f32;
        }
        let beat = (t * 2.0).fract();
        x = 0.3 * x + 0.5 * (-beat * 30.0).exp() * (std::f32::consts::TAU * 60.0 * t).sin();
        l.push(x * 0.5);
        r.push(x * 0.45);
    }
    AudioBuffer::from_stereo(sr, l, r)
}

fn run(quality: StretchQuality) -> (f64, f64, f64, f32) {
    let (mut h, mut e) = create_engine(EngineConfig {
        sample_rate: SR,
        stretch_quality: quality,
        ..EngineConfig::default()
    });
    for (deck, bpm, seed) in [(0, 124.0, 1.0), (1, 120.0, 1.37)] {
        h.load_deck(
            deck,
            Arc::new(music(44_100, 40.0, seed)),
            Some(BeatInfo {
                bpm,
                first_beat_secs: 0.0,
            }),
        )
        .unwrap();
        h.send(Command::SetKeylock { deck, on: true }).unwrap();
        h.send(Command::SetFader { deck, value: 1.0 }).unwrap();
        h.send(Command::Play { deck }).unwrap();
    }
    h.send(Command::SetTempo {
        deck: 0,
        ratio: 1.03,
    })
    .unwrap();
    h.send(Command::Sync {
        deck: 1,
        master: 0,
        max_range: Some(0.08),
    })
    .unwrap();

    let (mut ml, mut mr, mut cl, mut cr) = (
        vec![0.0f32; BLOCK],
        vec![0.0f32; BLOCK],
        vec![0.0f32; BLOCK],
        vec![0.0f32; BLOCK],
    );
    // Warm-up (stretcher preroll, caches).
    for _ in 0..200 {
        e.render(&mut ml, &mut mr, &mut cl, &mut cr);
    }
    let budget = BLOCK as f64 / f64::from(SR);
    let blocks = 30 * SR as usize / BLOCK;
    let mut loads = Vec::with_capacity(blocks);
    for _ in 0..blocks {
        let t = Instant::now();
        e.render(&mut ml, &mut mr, &mut cl, &mut cr);
        loads.push(t.elapsed().as_secs_f64() / budget);
    }
    let snap = h.snapshot();
    assert_eq!(snap.decks[1].synced_to, Some(0));
    assert!(snap.decks.iter().take(2).all(|d| d.playing && d.keylock));
    loads.sort_by(f64::total_cmp);
    let mean = loads.iter().sum::<f64>() / loads.len() as f64;
    let p99 = loads[loads.len() * 99 / 100];
    let max = *loads.last().unwrap();
    (mean, p99, max, snap.dsp_load)
}

#[test]
#[ignore = "benchmark: run with --release -- --ignored --nocapture"]
fn two_keylocked_synced_decks_dsp_load() {
    for (name, q) in [
        ("high", StretchQuality::High),
        ("economy", StretchQuality::Economy),
    ] {
        let (mean, p99, max, telemetry) = run(q);
        println!(
            "keylock {name:>7}: 2 decks @48k/{BLOCK}: mean {:.1} %, p99 {:.1} %, max {:.1} % \
             of the block budget (telemetry {:.1} %)",
            mean * 100.0,
            p99 * 100.0,
            max * 100.0,
            telemetry * 100.0
        );
    }
}
