//! End-to-end tests of the realtime engine (offline render, no device).

#![expect(clippy::unwrap_used, reason = "tests")]

use std::sync::Arc;

use assert_no_alloc::{AllocDisabler, assert_no_alloc};
use ssa_core::{
    BeatInfo, Command, Engine, EngineConfig, EngineHandle, LoopMode, PadBus, PadMode, PadParams,
    PadSample, PadSamples, SampleLoop, StretchQuality, XfaderAssign, create_engine,
    sync_tempo_ratio,
};
use ssa_dsp::{AudioBuffer, CrossfaderCurve, EqBand, EqBandKind, EqPreset};

#[global_allocator]
static ALLOC: AllocDisabler = AllocDisabler;

const SR: u32 = 48_000;
const BLOCK: usize = 256;

fn config() -> EngineConfig {
    EngineConfig {
        sample_rate: SR,
        stretch_quality: StretchQuality::Economy,
        ..EngineConfig::default()
    }
}

/// Click track: a short decaying 1 kHz burst on every beat.
fn click_track(sr: u32, bpm: f64, first_beat: f64, secs: f64) -> AudioBuffer {
    let frames = (secs * f64::from(sr)) as usize;
    let mut mono = vec![0f32; frames];
    let beat = 60.0 / bpm * f64::from(sr);
    let mut t = first_beat * f64::from(sr);
    while (t as usize) < frames {
        let start = t as usize;
        for k in 0..(sr as usize / 50).min(frames - start) {
            let env = (-(k as f32) / 200.0).exp();
            mono[start + k] =
                env * (std::f32::consts::TAU * 1_000.0 * k as f32 / sr as f32).sin() * 0.8;
        }
        t += beat;
    }
    AudioBuffer::from_mono(sr, mono)
}

fn tone(sr: u32, freq: f32, secs: f64) -> AudioBuffer {
    let frames = (secs * f64::from(sr)) as usize;
    AudioBuffer::from_mono(
        sr,
        (0..frames)
            .map(|i| (std::f32::consts::TAU * freq * i as f32 / sr as f32).sin() * 0.5)
            .collect(),
    )
}

struct Out {
    ml: Vec<f32>,
    mr: Vec<f32>,
    cl: Vec<f32>,
    cr: Vec<f32>,
}

impl Out {
    fn new(n: usize) -> Self {
        Self {
            ml: vec![0.0; n],
            mr: vec![0.0; n],
            cl: vec![0.0; n],
            cr: vec![0.0; n],
        }
    }
    fn render(&mut self, engine: &mut Engine) {
        engine.render(&mut self.ml, &mut self.mr, &mut self.cl, &mut self.cr);
    }
}

fn peak(x: &[f32]) -> f32 {
    x.iter().fold(0.0, |m, v| m.max(v.abs()))
}

fn send(h: &mut EngineHandle, c: Command) {
    h.send(c).unwrap();
}

fn render_secs(engine: &mut Engine, secs: f64) {
    let mut out = Out::new(BLOCK);
    for _ in 0..((secs * f64::from(SR)) as usize / BLOCK) {
        out.render(engine);
    }
}

#[test]
fn silence_preserves_assets_but_cancels_live_and_scheduled_playback() {
    let (mut handle, mut engine) = create_engine(config());
    let audio = Arc::new(tone(SR, 440.0, 5.0));
    for deck in 0..2 {
        handle.load_deck(deck, Arc::clone(&audio), None).unwrap();
        send(&mut handle, Command::Play { deck });
    }
    send(
        &mut handle,
        Command::LoadPad {
            pad: 0,
            audio,
            start: 0,
            end: SR as usize * 5,
        },
    );
    send(
        &mut handle,
        Command::PadOn {
            pad: 0,
            velocity: 1.0,
        },
    );
    send(
        &mut handle,
        Command::NoteRepeat {
            pad: Some(0),
            interval_beats: 0.25,
            swing: 0.0,
            velocity: 1.0,
        },
    );
    let mut output = Out::new(BLOCK);
    output.render(&mut engine);
    let future = handle.snapshot().frame + BLOCK as u64 * 4;
    handle
        .send_at(
            future,
            Command::PadOn {
                pad: 0,
                velocity: 1.0,
            },
        )
        .unwrap();
    output.render(&mut engine);
    let before = handle.snapshot();
    assert!(before.decks.iter().take(2).all(|deck| deck.playing));
    assert!(before.active_voices > 0);

    // One start is already pending on the audio thread, another is still in the ring.
    handle.send_at(future, Command::Play { deck: 1 }).unwrap();
    handle.silence();
    assert_no_alloc(|| output.render(&mut engine));
    render_secs(&mut engine, 0.4);
    let after = handle.snapshot();
    assert_eq!(after.active_voices, 0);
    for (old, deck) in before.decks.iter().zip(&after.decks).take(2) {
        assert!(deck.loaded && !deck.playing);
        assert_eq!(deck.position_secs, old.position_secs);
    }

    // An explicit new start can still mix both decks and use the loaded sample.
    send(&mut handle, Command::Play { deck: 0 });
    send(&mut handle, Command::Play { deck: 1 });
    send(
        &mut handle,
        Command::PadOn {
            pad: 0,
            velocity: 1.0,
        },
    );
    output.render(&mut engine);
    let restarted = handle.snapshot();
    assert!(restarted.decks.iter().take(2).all(|deck| deck.playing));
    assert_eq!(restarted.active_voices, 1);
}

#[test]
fn render_path_never_allocates_with_every_feature_active() {
    let (mut h, mut e) = create_engine(EngineConfig {
        decks: 4,
        ..config()
    });
    let a = Arc::new(click_track(44_100, 124.0, 0.1, 20.0));
    let b = Arc::new(click_track(SR, 120.0, 0.25, 20.0));
    h.load_deck(
        0,
        Arc::clone(&a),
        Some(BeatInfo {
            bpm: 124.0,
            first_beat_secs: 0.1,
        }),
    )
    .unwrap();
    h.load_deck(
        1,
        Arc::clone(&b),
        Some(BeatInfo {
            bpm: 120.0,
            first_beat_secs: 0.25,
        }),
    )
    .unwrap();
    for c in [
        Command::Play { deck: 0 },
        Command::Play { deck: 1 },
        Command::SetKeylock { deck: 0, on: true },
        Command::SetTempo {
            deck: 0,
            ratio: 1.04,
        },
        Command::Sync {
            deck: 1,
            master: 0,
            max_range: None,
        },
        Command::SetEq {
            deck: 0,
            low: 0.0,
            mid: 1.2,
            high: 0.8,
        },
        Command::SetFilter {
            deck: 1,
            value: -0.6,
        },
        Command::SetPfl { deck: 1, on: true },
        Command::SetCueMix(0.4),
        Command::SetCrossfader(0.3),
        Command::LoopBeats {
            deck: 0,
            beats: 4.0,
        },
        Command::SetHotCue { deck: 1, slot: 2 },
        Command::SetMasterEq(EqPreset::from_bands(
            -3.0,
            &[EqBand {
                kind: EqBandKind::LowShelf,
                freq_hz: 100.0,
                gain_db: 4.0,
                q: 0.7,
                enabled: true,
            }],
        )),
        Command::LoadPad {
            pad: 0,
            audio: Arc::clone(&b),
            start: 0,
            end: 4_800,
        },
        Command::SetPadParams {
            pad: 0,
            params: PadParams {
                choke_group: 1,
                ..PadParams::default()
            },
        },
        Command::NoteRepeat {
            pad: Some(0),
            interval_beats: 0.125,
            swing: 0.1,
            velocity: 0.9,
        },
    ] {
        send(&mut h, c);
    }
    for i in 0..64u64 {
        h.send_at(
            i * 997,
            Command::PadOn {
                pad: (i % 3) as usize,
                velocity: 0.7,
            },
        )
        .unwrap();
    }
    let scratch_frame = (200 * BLOCK) as u64;
    for (offset, command) in [
        (0, Command::ScratchStart { deck: 0 }),
        (
            0,
            Command::ScratchMove {
                deck: 0,
                delta_secs: -0.04,
                rate: -2.0,
            },
        ),
        (2_400, Command::ScratchEnd { deck: 0 }),
    ] {
        h.send_at(scratch_frame + offset, command).unwrap();
    }
    let mut out = Out::new(BLOCK);
    // Warm-up block outside the guard is NOT needed: the guard covers the first block too.
    assert_no_alloc(|| {
        for _ in 0..400 {
            out.render(&mut e);
        }
    });
    let snap = h.snapshot();
    assert!(snap.decks[0].playing && snap.decks[1].playing && snap.master_vu > 0.0);
}

#[test]
fn identical_sessions_render_identical_audio() {
    let run = || {
        let (mut h, mut e) = create_engine(config());
        let a = Arc::new(click_track(SR, 128.0, 0.0, 5.0));
        h.load_deck(
            0,
            a,
            Some(BeatInfo {
                bpm: 128.0,
                first_beat_secs: 0.0,
            }),
        )
        .unwrap();
        send(
            &mut h,
            Command::SetTempo {
                deck: 0,
                ratio: 1.03,
            },
        );
        send(&mut h, Command::Play { deck: 0 });
        let mut all = Vec::new();
        let mut out = Out::new(BLOCK);
        for _ in 0..200 {
            out.render(&mut e);
            all.extend_from_slice(&out.ml);
        }
        all
    };
    assert_eq!(run(), run());
}

#[test]
fn scheduled_pad_hit_lands_on_its_exact_frame() {
    let (mut h, mut e) = create_engine(config());
    let mut impulse = vec![0f32; 1_000];
    impulse[0] = 1.0;
    send(
        &mut h,
        Command::LoadPad {
            pad: 5,
            audio: Arc::new(AudioBuffer::from_mono(SR, impulse)),
            start: 0,
            end: 1_000,
        },
    );
    h.send_at(
        1_000,
        Command::PadOn {
            pad: 5,
            velocity: 1.0,
        },
    )
    .unwrap();
    let mut out = Out::new(4_096);
    out.render(&mut e);
    let first = out.ml.iter().position(|v| v.abs() > 0.0);
    assert_eq!(first, Some(1_000));
}

#[test]
fn note_repeat_at_one_thirty_second_does_not_pile_up_voices() {
    let (mut h, mut e) = create_engine(config());
    send(&mut h, Command::SetBpm(180.0));
    send(
        &mut h,
        Command::LoadPad {
            pad: 0,
            audio: Arc::new(tone(SR, 200.0, 1.0)),
            start: 0,
            end: SR as usize,
        },
    );
    send(
        &mut h,
        Command::NoteRepeat {
            pad: Some(0),
            interval_beats: 0.125,
            swing: 0.0,
            velocity: 1.0,
        },
    );
    let mut max_voices = 0;
    let mut out = Out::new(BLOCK);
    for _ in 0..(10 * SR as usize / BLOCK) {
        out.render(&mut e);
        max_voices = max_voices.max(h.snapshot().active_voices);
    }
    assert!(max_voices <= 2, "voices piled up: {max_voices}");
}

#[test]
fn choke_group_cuts_the_other_pad() {
    let (mut h, mut e) = create_engine(config());
    let long = Arc::new(tone(SR, 300.0, 2.0));
    for pad in [0, 1] {
        send(
            &mut h,
            Command::LoadPad {
                pad,
                audio: Arc::clone(&long),
                start: 0,
                end: 2 * SR as usize,
            },
        );
        send(
            &mut h,
            Command::SetPadParams {
                pad,
                params: PadParams {
                    choke_group: 3,
                    ..PadParams::default()
                },
            },
        );
    }
    send(
        &mut h,
        Command::PadOn {
            pad: 0,
            velocity: 1.0,
        },
    );
    render_secs(&mut e, 0.1);
    send(
        &mut h,
        Command::PadOn {
            pad: 1,
            velocity: 1.0,
        },
    );
    render_secs(&mut e, 0.1);
    assert_eq!(h.snapshot().active_voices, 1);
}

#[test]
fn gate_pad_stops_after_release() {
    let (mut h, mut e) = create_engine(config());
    send(
        &mut h,
        Command::LoadPad {
            pad: 2,
            audio: Arc::new(tone(SR, 300.0, 2.0)),
            start: 0,
            end: 2 * SR as usize,
        },
    );
    send(
        &mut h,
        Command::SetPadParams {
            pad: 2,
            params: PadParams {
                mode: PadMode::Gate,
                release_ms: 10.0,
                ..PadParams::default()
            },
        },
    );
    send(
        &mut h,
        Command::PadOn {
            pad: 2,
            velocity: 1.0,
        },
    );
    render_secs(&mut e, 0.1);
    send(&mut h, Command::PadOff { pad: 2 });
    render_secs(&mut e, 0.1);
    assert_eq!(h.snapshot().active_voices, 0);
}

/// Beat phase of a deck from its reported position and its known grid.
fn phase(pos: f64, bpm_original: f64, first: f64) -> f64 {
    ((pos - first) / (60.0 / bpm_original)).rem_euclid(1.0)
}

#[test]
fn sync_locks_tempo_and_phase_without_drift_over_thirty_seconds() {
    let (mut h, mut e) = create_engine(config());
    h.load_deck(
        0,
        Arc::new(click_track(SR, 124.0, 0.05, 60.0)),
        Some(BeatInfo {
            bpm: 124.0,
            first_beat_secs: 0.05,
        }),
    )
    .unwrap();
    h.load_deck(
        1,
        Arc::new(click_track(44_100, 120.0, 0.31, 60.0)),
        Some(BeatInfo {
            bpm: 120.0,
            first_beat_secs: 0.31,
        }),
    )
    .unwrap();
    send(&mut h, Command::Play { deck: 0 });
    send(&mut h, Command::Play { deck: 1 });
    render_secs(&mut e, 1.0);
    send(
        &mut h,
        Command::Sync {
            deck: 1,
            master: 0,
            max_range: None,
        },
    );
    render_secs(&mut e, 30.0);
    let s = h.snapshot();
    assert!((s.decks[1].effective_bpm.unwrap() - 124.0).abs() < 1e-9);
    let p0 = phase(s.decks[0].position_secs, 124.0, 0.05);
    let p1 = phase(s.decks[1].position_secs, 120.0, 0.31);
    let mut d = (p0 - p1).abs();
    d = d.min(1.0 - d);
    assert!(d < 0.005, "phase drift {d} beats");
}

#[test]
fn sync_follows_master_tempo_changes() {
    let (mut h, mut e) = create_engine(config());
    h.load_deck(
        0,
        Arc::new(click_track(SR, 128.0, 0.0, 30.0)),
        Some(BeatInfo {
            bpm: 128.0,
            first_beat_secs: 0.0,
        }),
    )
    .unwrap();
    h.load_deck(
        1,
        Arc::new(click_track(SR, 64.0, 0.0, 30.0)),
        Some(BeatInfo {
            bpm: 64.0,
            first_beat_secs: 0.0,
        }),
    )
    .unwrap();
    send(
        &mut h,
        Command::Sync {
            deck: 1,
            master: 0,
            max_range: None,
        },
    );
    send(
        &mut h,
        Command::SetTempo {
            deck: 0,
            ratio: 1.1,
        },
    );
    render_secs(&mut e, 0.1);
    // 64 BPM folds to half time of 128: ratio = 128*1.1/64 = 2.2 → folded to 1.1.
    assert!((h.snapshot().decks[1].tempo - 1.1).abs() < 1e-9);
}

#[test]
fn sync_ratio_folds_octaves_and_respects_the_pitch_range() {
    let close = |a: Option<f64>, b: f64| a.is_some_and(|a| (a - b).abs() < 1e-9);
    // Council case: master 108 BPM, deck detected at 174 (double of ~87).
    let raw = 108.0 / 174.0;
    assert!(
        close(sync_tempo_ratio(raw, None), raw * 2.0),
        "unlimited folds to +24 %"
    );
    assert_eq!(sync_tempo_ratio(raw, Some(0.08)), None);
    assert_eq!(sync_tempo_ratio(raw, Some(0.16)), None);
    assert!(close(sync_tempo_ratio(raw, Some(0.5)), raw * 2.0));
    // Doubled detection that fits once folded: 128 vs 66 → ×0.5 → 0.9697 (−3 %).
    assert!(close(
        sync_tempo_ratio(128.0 / 66.0, Some(0.08)),
        64.0 / 66.0
    ));
    // Exactly half/double time → 1.0.
    assert!(close(sync_tempo_ratio(2.0, Some(0.08)), 1.0));
    assert!(close(sync_tempo_ratio(0.5, Some(0.08)), 1.0));
    // Range edge is inclusive; outside is refused.
    assert!(close(sync_tempo_ratio(1.08, Some(0.08)), 1.08));
    assert_eq!(sync_tempo_ratio(1.081, Some(0.08)), None);
    // Folding picks the octave closest to 1 (0.70 rather than 1.40).
    assert!(close(sync_tempo_ratio(1.4, None), 0.7));
    assert_eq!(sync_tempo_ratio(0.0, None), None);
    assert_eq!(sync_tempo_ratio(f64::NAN, None), None);
}

fn two_click_decks(bpm_a: f64, bpm_b: f64) -> (EngineHandle, Engine) {
    let (mut h, e) = create_engine(config());
    for (deck, bpm) in [(0, bpm_a), (1, bpm_b)] {
        h.load_deck(
            deck,
            Arc::new(click_track(SR, bpm, 0.0, 20.0)),
            Some(BeatInfo {
                bpm,
                first_beat_secs: 0.0,
            }),
        )
        .unwrap();
    }
    (h, e)
}

#[test]
fn sync_out_of_pitch_range_is_refused() {
    let (mut h, mut e) = two_click_decks(108.0, 174.0);
    send(&mut h, Command::Play { deck: 0 });
    send(
        &mut h,
        Command::Sync {
            deck: 1,
            master: 0,
            max_range: Some(0.08),
        },
    );
    render_secs(&mut e, 0.1);
    let d = &h.snapshot().decks[1];
    assert!((d.tempo - 1.0).abs() < 1e-12, "tempo {}", d.tempo);
    assert_eq!(d.synced_to, None);
}

#[test]
fn sync_within_range_folds_and_follows_clamped_to_the_range() {
    // 128 vs 66: folds to half time (−3 %), inside ±8 %.
    let (mut h, mut e) = two_click_decks(128.0, 66.0);
    send(&mut h, Command::Play { deck: 0 });
    send(
        &mut h,
        Command::Sync {
            deck: 1,
            master: 0,
            max_range: Some(0.08),
        },
    );
    render_secs(&mut e, 0.1);
    let d = &h.snapshot().decks[1];
    assert_eq!(d.synced_to, Some(0));
    assert!((d.tempo - 64.0 / 66.0).abs() < 1e-9, "tempo {}", d.tempo);
    assert!((d.effective_bpm.unwrap() - 64.0).abs() < 1e-9);

    // Master speeds up 20 %: the follower keeps the fold and stops at +8 %.
    send(
        &mut h,
        Command::SetTempo {
            deck: 0,
            ratio: 1.2,
        },
    );
    render_secs(&mut e, 0.1);
    let d = &h.snapshot().decks[1];
    assert_eq!(d.synced_to, Some(0));
    assert!((d.tempo - 1.08).abs() < 1e-9, "tempo {}", d.tempo);
}

#[test]
fn a_track_that_played_out_reports_ended_and_play_restarts_it() {
    for keylock in [false, true] {
        let (mut h, mut e) = create_engine(config());
        h.load_deck(0, Arc::new(tone(SR, 220.0, 1.0)), None)
            .unwrap();
        send(
            &mut h,
            Command::SetKeylock {
                deck: 0,
                on: keylock,
            },
        );
        send(&mut h, Command::Play { deck: 0 });
        render_secs(&mut e, 1.5);
        let d = &h.snapshot().decks[0];
        assert!(d.ended && !d.playing, "keylock {keylock}: {d:?}");
        assert!((d.position_secs - d.duration_secs).abs() < 1e-6);

        send(&mut h, Command::Play { deck: 0 });
        render_secs(&mut e, 0.1);
        let d = &h.snapshot().decks[0];
        assert!(!d.ended && d.playing, "keylock {keylock}: {d:?}");
        assert!(d.position_secs < 0.2, "restarted at {}", d.position_secs);
    }
}

#[test]
fn loop_keeps_the_playhead_inside_its_bounds() {
    let (mut h, mut e) = create_engine(config());
    h.load_deck(
        0,
        Arc::new(click_track(SR, 120.0, 0.0, 30.0)),
        Some(BeatInfo {
            bpm: 120.0,
            first_beat_secs: 0.0,
        }),
    )
    .unwrap();
    send(&mut h, Command::Seek { deck: 0, secs: 4.2 });
    send(&mut h, Command::Play { deck: 0 });
    send(
        &mut h,
        Command::LoopBeats {
            deck: 0,
            beats: 4.0,
        },
    );
    let mut out = Out::new(BLOCK);
    for _ in 0..(10 * SR as usize / BLOCK) {
        out.render(&mut e);
        let d = &h.snapshot().decks[0];
        let (s, end) = d.loop_secs.unwrap();
        assert!((s - 4.0).abs() < 1e-9 && (end - 6.0).abs() < 1e-9);
        assert!(
            d.position_secs >= s - 1e-6 && d.position_secs <= end + 1e-6,
            "pos {}",
            d.position_secs
        );
    }
}

#[test]
fn beat_jump_clamps_an_active_loop_without_shrinking_it() {
    let (mut h, mut e) = create_engine(config());
    h.load_deck(
        0,
        Arc::new(tone(SR, 440.0, 8.0)),
        Some(BeatInfo {
            bpm: 120.0,
            first_beat_secs: 0.0,
        }),
    )
    .unwrap();
    send(
        &mut h,
        Command::Seek {
            deck: 0,
            secs: 1.25,
        },
    );
    send(
        &mut h,
        Command::LoopBeats {
            deck: 0,
            beats: 2.0,
        },
    );
    send(
        &mut h,
        Command::BeatJump {
            deck: 0,
            beats: -4.0,
        },
    );
    render_secs(&mut e, 0.01);
    let deck = &h.snapshot().decks[0];
    assert_eq!(deck.loop_secs, Some((0.0, 1.0)));
    assert!((deck.position_secs - 0.25).abs() < 1e-9);

    send(
        &mut h,
        Command::BeatJump {
            deck: 0,
            beats: 16.0,
        },
    );
    render_secs(&mut e, 0.01);
    let deck = &h.snapshot().decks[0];
    assert_eq!(deck.loop_secs, Some((7.0, 8.0)));
    assert!((deck.position_secs - 7.25).abs() < 1e-9);
}

#[test]
fn resizing_an_active_loop_keeps_its_in_point() {
    let (mut h, mut e) = create_engine(config());
    h.load_deck(
        0,
        Arc::new(tone(SR, 440.0, 8.0)),
        Some(BeatInfo {
            bpm: 120.0,
            first_beat_secs: 0.0,
        }),
    )
    .unwrap();
    send(
        &mut h,
        Command::Seek {
            deck: 0,
            secs: 1.25,
        },
    );
    send(
        &mut h,
        Command::LoopBeats {
            deck: 0,
            beats: 4.0,
        },
    );
    send(
        &mut h,
        Command::Seek {
            deck: 0,
            secs: 2.25,
        },
    );
    send(
        &mut h,
        Command::LoopBeats {
            deck: 0,
            beats: 8.0,
        },
    );
    render_secs(&mut e, 0.01);
    let deck = &h.snapshot().decks[0];
    assert_eq!(deck.loop_secs, Some((1.0, 5.0)));
    assert!((deck.position_secs - 2.25).abs() < 1e-9);

    send(
        &mut h,
        Command::LoopBeats {
            deck: 0,
            beats: 2.0,
        },
    );
    render_secs(&mut e, 0.01);
    let deck = &h.snapshot().decks[0];
    assert_eq!(deck.loop_secs, Some((1.0, 2.0)));
    assert!((deck.position_secs - 1.0).abs() < 1e-9);
}

#[test]
fn keylock_advances_at_the_tempo_rate() {
    let (mut h, mut e) = create_engine(config());
    h.load_deck(0, Arc::new(tone(SR, 440.0, 30.0)), None)
        .unwrap();
    send(&mut h, Command::SetKeylock { deck: 0, on: true });
    send(
        &mut h,
        Command::SetTempo {
            deck: 0,
            ratio: 1.2,
        },
    );
    send(&mut h, Command::Play { deck: 0 });
    render_secs(&mut e, 1.0);
    let p1 = h.snapshot().decks[0].position_secs;
    render_secs(&mut e, 10.0);
    let p2 = h.snapshot().decks[0].position_secs;
    let advanced = p2 - p1;
    assert!((advanced - 12.0).abs() < 0.02, "advanced {advanced}");
}

#[test]
fn crossfader_full_left_silences_the_b_side() {
    let (mut h, mut e) = create_engine(config());
    h.load_deck(1, Arc::new(tone(SR, 440.0, 5.0)), None)
        .unwrap();
    send(
        &mut h,
        Command::SetXfaderAssign {
            deck: 1,
            assign: XfaderAssign::B,
        },
    );
    send(&mut h, Command::SetCrossfaderCurve(CrossfaderCurve::Smooth));
    send(&mut h, Command::SetCrossfader(-1.0));
    send(&mut h, Command::Play { deck: 1 });
    render_secs(&mut e, 0.5);
    let mut out = Out::new(BLOCK);
    out.render(&mut e);
    assert!(peak(&out.ml) < 1e-4);
}

#[test]
fn pfl_sends_a_closed_channel_to_the_headphones_only() {
    let (mut h, mut e) = create_engine(config());
    h.load_deck(0, Arc::new(tone(SR, 440.0, 5.0)), None)
        .unwrap();
    send(
        &mut h,
        Command::SetFader {
            deck: 0,
            value: 0.0,
        },
    );
    send(&mut h, Command::SetPfl { deck: 0, on: true });
    send(&mut h, Command::SetCueMix(0.0));
    send(&mut h, Command::Play { deck: 0 });
    render_secs(&mut e, 0.5);
    let mut out = Out::new(BLOCK);
    out.render(&mut e);
    assert!(peak(&out.ml) < 1e-4 && peak(&out.cl) > 0.1);
}

#[test]
fn cue_button_previews_while_held_and_returns_on_release() {
    let (mut h, mut e) = create_engine(config());
    h.load_deck(0, Arc::new(tone(SR, 440.0, 30.0)), None)
        .unwrap();
    send(&mut h, Command::Seek { deck: 0, secs: 3.0 });
    send(&mut h, Command::CuePress { deck: 0 });
    render_secs(&mut e, 1.0);
    assert!(h.snapshot().decks[0].playing);
    send(&mut h, Command::CueRelease { deck: 0 });
    render_secs(&mut e, 0.05);
    let d = &h.snapshot().decks[0];
    assert!(!d.playing && (d.position_secs - 3.0).abs() < 1e-6);
}

#[test]
fn hot_cue_is_quantized_and_jumping_plays_from_it() {
    let (mut h, mut e) = create_engine(config());
    h.load_deck(
        0,
        Arc::new(click_track(SR, 120.0, 0.0, 30.0)),
        Some(BeatInfo {
            bpm: 120.0,
            first_beat_secs: 0.0,
        }),
    )
    .unwrap();
    send(&mut h, Command::Seek { deck: 0, secs: 2.1 });
    send(&mut h, Command::SetHotCue { deck: 0, slot: 0 });
    send(
        &mut h,
        Command::Seek {
            deck: 0,
            secs: 10.0,
        },
    );
    send(&mut h, Command::JumpHotCue { deck: 0, slot: 0 });
    render_secs(&mut e, 0.01);
    let d = &h.snapshot().decks[0];
    assert_eq!(d.hot_cues[0], Some(2.0));
    assert!(d.playing && d.position_secs >= 2.0 && d.position_secs < 2.1);
}

#[test]
fn replaced_buffers_come_back_as_garbage() {
    let (mut h, mut e) = create_engine(config());
    h.load_deck(0, Arc::new(tone(SR, 440.0, 1.0)), None)
        .unwrap();
    render_secs(&mut e, 0.01);
    h.load_deck(0, Arc::new(tone(SR, 220.0, 1.0)), None)
        .unwrap();
    render_secs(&mut e, 0.01);
    // Old buffer + old stretcher.
    assert_eq!(h.collect_garbage(), 2);
}

#[test]
fn master_never_exceeds_the_limiter_ceiling() {
    let (mut h, mut e) = create_engine(config());
    let loud = Arc::new(AudioBuffer::from_mono(SR, vec![1.0; SR as usize * 2]));
    for d in 0..2 {
        h.load_deck(d, Arc::clone(&loud), None).unwrap();
        send(
            &mut h,
            Command::SetXfaderAssign {
                deck: d,
                assign: XfaderAssign::Thru,
            },
        );
        send(&mut h, Command::SetTrim { deck: d, gain: 2.0 });
        send(&mut h, Command::Play { deck: d });
    }
    send(&mut h, Command::SetMasterVolume(1.0));
    let mut out = Out::new(BLOCK);
    let ceiling = ssa_dsp::db_to_gain(-1.0) + 1e-6;
    for _ in 0..100 {
        out.render(&mut e);
        assert!(peak(&out.ml) <= ceiling && peak(&out.mr) <= ceiling);
    }
}

#[test]
fn preview_bus_reaches_master_and_headphones_without_allocating() {
    let preview = 433;
    let (mut h, mut e) = create_engine(EngineConfig {
        pads: 434,
        ..config()
    });
    // Sustained chord on the pads bus, muted by the pads volume.
    for pad in 0..8 {
        send(
            &mut h,
            Command::LoadPad {
                pad,
                audio: Arc::new(tone(SR, 200.0 + pad as f32 * 50.0, 4.0)),
                start: 0,
                end: 4 * SR as usize,
            },
        );
        send(
            &mut h,
            Command::SetPadParams {
                pad,
                params: PadParams {
                    mode: PadMode::Gate,
                    release_ms: 300.0,
                    ..PadParams::default()
                },
            },
        );
        send(&mut h, Command::PadOn { pad, velocity: 1.0 });
    }
    send(&mut h, Command::SetPadsVolume(0.0));
    send(&mut h, Command::SetCueMix(0.0));
    send(
        &mut h,
        Command::LoadPad {
            pad: preview,
            audio: Arc::new(tone(SR, 440.0, 1.0)),
            start: 0,
            end: SR as usize,
        },
    );
    send(
        &mut h,
        Command::SetPadParams {
            pad: preview,
            params: PadParams {
                mode: PadMode::Gate,
                bus: PadBus::Preview,
                ..PadParams::default()
            },
        },
    );
    send(
        &mut h,
        Command::PadOn {
            pad: preview,
            velocity: 1.0,
        },
    );
    // Let the pads volume glide to zero and its meter fall.
    render_secs(&mut e, 0.5);
    let mut out = Out::new(BLOCK);
    assert_no_alloc(|| {
        for _ in 0..40 {
            out.render(&mut e);
        }
    });
    let snap = h.snapshot();
    assert_eq!((snap.preview_voices, snap.active_voices), (1, 9));
    assert!(
        peak(&out.ml) > 0.1 && peak(&out.cl) > 0.1,
        "preview must be on air and in the phones"
    );
    assert!(snap.pads_vu < 0.01, "pads bus is muted");
    // Natural end: the 1 s region runs out.
    render_secs(&mut e, 0.5);
    assert_eq!(h.snapshot().preview_voices, 0);
}

#[test]
fn stealing_prefers_released_voices() {
    let (mut h, mut e) = create_engine(EngineConfig {
        pad_voices: 4,
        ..config()
    });
    for pad in 0..5 {
        send(
            &mut h,
            Command::LoadPad {
                pad,
                audio: Arc::new(tone(SR, 300.0, 4.0)),
                start: 0,
                end: 4 * SR as usize,
            },
        );
        send(
            &mut h,
            Command::SetPadParams {
                pad,
                params: PadParams {
                    mode: PadMode::Gate,
                    release_ms: 2_000.0,
                    ..PadParams::default()
                },
            },
        );
    }
    for pad in 0..4 {
        send(&mut h, Command::PadOn { pad, velocity: 1.0 });
    }
    render_secs(&mut e, 0.05);
    // Pad 2 is released (still sounding); the new hit must take its voice, not the oldest.
    send(&mut h, Command::PadOff { pad: 2 });
    render_secs(&mut e, 0.05);
    send(
        &mut h,
        Command::PadOn {
            pad: 4,
            velocity: 1.0,
        },
    );
    render_secs(&mut e, 0.05);
    // Pad 0 (the oldest) must still sound: release everything else and wait.
    for pad in [1, 3, 4] {
        send(&mut h, Command::PadOff { pad });
    }
    render_secs(&mut e, 2.5);
    assert_eq!(h.snapshot().active_voices, 1);
}

fn looped_pad(h: &mut EngineHandle, mode: LoopMode, release_ms: f32) {
    let audio = Arc::new(tone(SR, 1_000.0, 0.5));
    let mut samples = Box::new(PadSamples::default());
    samples.samples[0] = Some(PadSample {
        // 1 234 frames is not a whole number of 48-frame periods: the raw wrap would step.
        sample_loop: Some(SampleLoop {
            mode,
            start: 4_800,
            end: 4_800 + 1_234,
        }),
        ..PadSample::whole(audio)
    });
    send(h, Command::LoadPadSamples { pad: 0, samples });
    send(
        h,
        Command::SetPadParams {
            pad: 0,
            params: PadParams {
                mode: PadMode::Gate,
                release_ms,
                ..PadParams::default()
            },
        },
    );
}

fn max_step(x: &[f32]) -> f32 {
    x.windows(2).fold(0.0, |m, w| m.max((w[1] - w[0]).abs()))
}

#[test]
fn sustain_loop_holds_the_note_without_steps_and_plays_out_on_release() {
    let (mut h, mut e) = create_engine(config());
    looped_pad(&mut h, LoopMode::Sustain, 5_000.0);
    send(
        &mut h,
        Command::PadOn {
            pad: 0,
            velocity: 1.0,
        },
    );
    let mut out = Out::new(BLOCK);
    let mut steps = 0f32;
    let mut level = 0f32;
    assert_no_alloc(|| {
        // 2 s held on a 0.5 s sample.
        for i in 0..(2 * SR as usize / BLOCK) {
            out.render(&mut e);
            if i > 4 {
                steps = steps.max(max_step(&out.ml));
                level = level.max(peak(&out.ml));
            }
        }
    });
    assert_eq!(h.snapshot().active_voices, 1, "the loop must hold the note");
    // A 1 kHz sine moves at most 2π·1000/48000 of its peak per frame.
    let slope = level * std::f32::consts::TAU * 1_000.0 / SR as f32;
    assert!(steps < slope * 1.15, "step {steps} vs sine slope {slope}");
    // Released: leaves the loop and stops at the sample end, long before the 5 s release.
    send(&mut h, Command::PadOff { pad: 0 });
    render_secs(&mut e, 0.6);
    assert_eq!(h.snapshot().active_voices, 0);
}

#[test]
fn continuous_loop_keeps_looping_through_the_release() {
    let (mut h, mut e) = create_engine(config());
    looped_pad(&mut h, LoopMode::Continuous, 5_000.0);
    send(
        &mut h,
        Command::PadOn {
            pad: 0,
            velocity: 1.0,
        },
    );
    render_secs(&mut e, 1.0);
    send(&mut h, Command::PadOff { pad: 0 });
    render_secs(&mut e, 1.0);
    assert_eq!(h.snapshot().active_voices, 1);
}

#[test]
fn round_robin_alternatives_rotate_per_hit() {
    let (mut h, mut e) = create_engine(config());
    let dc = |v: f32| Arc::new(AudioBuffer::from_mono(SR, vec![v; SR as usize / 10]));
    let mut samples = Box::new(PadSamples::default());
    samples.samples[0] = Some(PadSample::whole(dc(0.1)));
    samples.samples[1] = Some(PadSample {
        gain: 3.0,
        ..PadSample::whole(dc(0.1))
    });
    send(&mut h, Command::LoadPadSamples { pad: 5, samples });
    let mut levels = Vec::new();
    for _ in 0..4 {
        send(
            &mut h,
            Command::PadOn {
                pad: 5,
                velocity: 1.0,
            },
        );
        let mut out = Out::new(BLOCK);
        out.render(&mut e);
        out.render(&mut e);
        levels.push(peak(&out.ml));
        render_secs(&mut e, 0.2);
    }
    assert!(
        levels[1] > levels[0] * 2.5 && levels[3] > levels[2] * 2.5,
        "{levels:?}"
    );
    assert!((levels[0] - levels[2]).abs() < 1e-4, "{levels:?}");
}

#[test]
fn recording_tap_copies_the_master_without_allocating() {
    let (mut h, mut e) = create_engine(config());
    send(
        &mut h,
        Command::LoadPad {
            pad: 0,
            audio: Arc::new(tone(SR, 440.0, 2.0)),
            start: 0,
            end: 2 * SR as usize,
        },
    );
    send(
        &mut h,
        Command::PadOn {
            pad: 0,
            velocity: 1.0,
        },
    );
    let (tap, mut reader) = ssa_core::record_tap(SR as usize);
    send(&mut h, Command::StartRecording(tap));
    let mut out = Out::new(BLOCK);
    let mut rendered = Vec::new();
    for _ in 0..20 {
        assert_no_alloc(|| out.render(&mut e));
        for (l, r) in out.ml.iter().zip(&out.mr) {
            rendered.extend([*l, *r]);
        }
    }
    send(&mut h, Command::StopRecording);
    assert_no_alloc(|| out.render(&mut e));
    assert!(reader.is_closed());
    let mut recorded = Vec::new();
    reader.read_into(&mut recorded);
    assert_eq!(recorded, rendered);
    assert_eq!(reader.dropped_frames(), 0);
}
