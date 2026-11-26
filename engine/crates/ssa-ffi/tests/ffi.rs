//! End-to-end tests of the C ABI (no audio device: rendering is pumped offline).
#![allow(unsafe_code, clippy::unwrap_used, clippy::expect_used, missing_docs)]

use std::ffi::{CString, c_char};
use std::time::{Duration, Instant};

use ssa_dsp::AudioBuffer;
use ssa_ffi::*;
use ssa_media::{WavFormat, write_wav};

struct Engine(*mut SsaEngine, std::cell::RefCell<Vec<serde_json::Value>>);

impl Engine {
    fn new(decks: u32) -> Self {
        Self::with_pads(decks, 0, 0)
    }

    fn with_pads(decks: u32, pads: u32, command_capacity: u32) -> Self {
        let mut cfg = SsaConfig::default();
        // SAFETY: valid out pointer.
        assert_eq!(unsafe { ssa_config_default(&mut cfg) }, SSA_OK);
        cfg.sample_rate = 48_000;
        cfg.decks = decks;
        cfg.pads = pads;
        cfg.command_capacity = command_capacity;
        cfg.max_block = 512;
        cfg.stretch_quality = SSA_STRETCH_ECONOMY;
        // SAFETY: valid config.
        let p = unsafe { ssa_engine_new(&cfg) };
        assert!(!p.is_null(), "{}", last_error());
        Self(p, std::cell::RefCell::default())
    }

    fn cmd(&self, json: &str) -> i32 {
        let c = CString::new(json).unwrap();
        // SAFETY: valid engine and string.
        unsafe { ssa_engine_command_json(self.0, c.as_ptr(), -1) }
    }

    fn render(&self, frames: usize) -> Vec<f32> {
        let mut l = vec![0.0f32; frames];
        let mut r = vec![0.0f32; frames];
        // SAFETY: valid engine, buffers of `frames` floats, null cue buses allowed.
        let rc = unsafe {
            ssa_engine_render(
                self.0,
                l.as_mut_ptr(),
                r.as_mut_ptr(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                frames,
            )
        };
        assert_eq!(rc, SSA_OK, "{}", last_error());
        l
    }

    fn snapshot(&self) -> SsaSnapshot {
        let mut s = SsaSnapshot::default();
        // SAFETY: valid engine and out pointer.
        assert_eq!(unsafe { ssa_snapshot(self.0, &mut s) }, SSA_OK);
        s
    }

    fn events(&self) -> Vec<serde_json::Value> {
        let mut buf = vec![0u8; 64 * 1024];
        // SAFETY: valid engine; buffer of `buf.len()` bytes.
        let n = unsafe { ssa_poll_events(self.0, buf.as_mut_ptr().cast::<c_char>(), buf.len()) };
        assert!(n >= 0, "{}", last_error());
        std::str::from_utf8(&buf[..usize::try_from(n).unwrap()])
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }

    /// Pumps the engine until an event of `kind` arrives.
    fn wait_event(&self, kind: &str) -> serde_json::Value {
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            let fresh = self.events();
            self.1.borrow_mut().extend(fresh);
            let mut backlog = self.1.borrow_mut();
            if let Some(i) = backlog.iter().position(|e| e["type"] == kind) {
                return backlog.remove(i);
            }
            assert!(
                !backlog.iter().any(|e| e["type"] == "loadFailed"
                    || kind != "instrumentKitFailed" && e["type"] == "instrumentKitFailed"),
                "{backlog:?}"
            );
            drop(backlog);
            assert!(Instant::now() < deadline, "timed out waiting for {kind}");
            self.render(256);
            std::thread::sleep(Duration::from_millis(2));
        }
    }
}

#[test]
fn instrument_kit_requires_reserved_pads_and_reports_each_job() {
    const PREPARE: &str = r#"{"type":"prepareInstruments"}"#;
    let default = Engine::new(2);
    assert_eq!(default.cmd(PREPARE), SSA_ERR_INVALID_ARGUMENT);
    assert!(last_error().contains("432"));

    let expanded = Engine::with_pads(2, 432, 0);
    let first = expanded.cmd(PREPARE);
    let second = expanded.cmd(PREPARE);
    assert!(first > 0 && second > first, "{}", last_error());
    let a = expanded.wait_event("instrumentKitReady")["job"]
        .as_i64()
        .unwrap();
    let b = expanded.wait_event("instrumentKitReady")["job"]
        .as_i64()
        .unwrap();
    assert_eq!([a.min(b), a.max(b)], [i64::from(first), i64::from(second)]);
    let cached = expanded.cmd(PREPARE);
    assert_eq!(expanded.wait_event("instrumentKitReady")["job"], cached);
}

#[test]
fn instrument_kit_retries_after_the_render_queue_stalls() {
    const PREPARE: &str = r#"{"type":"prepareInstruments"}"#;
    let engine = Engine::with_pads(2, 432, 16);
    let failed = engine.cmd(PREPARE);
    assert!(failed > 0, "{}", last_error());
    // Do not render until the loader reaches its queue timeout.
    let deadline = Instant::now() + Duration::from_secs(6);
    loop {
        if let Some(event) = engine
            .events()
            .into_iter()
            .find(|e| e["type"] == "instrumentKitFailed")
        {
            assert_eq!(event["job"], failed);
            assert!(event["message"].as_str().unwrap().contains("queue"));
            break;
        }
        assert!(Instant::now() < deadline, "kit never reported its failure");
        std::thread::park_timeout(Duration::from_millis(5));
    }
    let retried = engine.cmd(PREPARE);
    assert!(retried > failed, "{}", last_error());
    assert_eq!(engine.wait_event("instrumentKitReady")["job"], retried);
}

fn instrument_hit(engine: &Engine, pad: u32) -> i32 {
    // SAFETY: live engine handle with the expanded instrument bank.
    unsafe { ssa_pad_on(engine.0, pad, 0.85, -1) }
}

fn instrument_release(engine: &Engine, pad: u32) -> i32 {
    // SAFETY: live engine handle with the expanded instrument bank.
    unsafe { ssa_pad_off(engine.0, pad, -1) }
}

fn peak(samples: &[f32]) -> f32 {
    samples
        .iter()
        .fold(0.0, |peak, sample| peak.max(sample.abs()))
}

fn tone_energy(samples: &[f32], hz: f64) -> f64 {
    let phase_step = std::f64::consts::TAU * hz / 48_000.0;
    let mut phase: f64 = 0.0;
    let mut result = (0.0, 0.0);
    for &sample in samples {
        let (sin, cos) = phase.sin_cos();
        result.0 += f64::from(sample) * sin;
        result.1 += f64::from(sample) * cos;
        phase += phase_step;
    }
    result.0.hypot(result.1)
}

#[test]
fn instrument_bank_renders_each_voice_at_the_requested_pitch() {
    let engine = Engine::with_pads(2, 432, 0);
    let job = engine.cmd(r#"{"type":"prepareInstruments"}"#);
    assert!(job > 0, "{}", last_error());
    assert_eq!(engine.wait_event("instrumentKitReady")["job"], job);

    for voice_base in [144, 192, 240, 288, 336, 384] {
        for note in [36u32, 57, 83] {
            let pad = voice_base + (note - 36);
            let note = f64::from(note);
            let frequency = 440.0 * 2.0f64.powf((note - 69.0) / 12.0);
            assert_eq!(instrument_hit(&engine, pad), SSA_OK);
            let audio = engine.render(12_000);
            assert!(peak(&audio) > 0.02, "no PCM from melodic pad {pad}");
            let window = &audio[2_400..];
            let correct = tone_energy(window, frequency);
            let semitone_up = tone_energy(window, frequency * 2.0f64.powf(1.0 / 12.0));
            assert!(
                correct > semitone_up * 1.5,
                "pitch off on pad {pad}: {correct} / {semitone_up}"
            );
            assert_eq!(engine.cmd(r#"{"type":"silence"}"#), SSA_OK);
            engine.render(512);
        }
    }
    for pad in 128..136 {
        assert_eq!(instrument_hit(&engine, pad), SSA_OK);
        assert!(
            peak(&engine.render(2_400)) > 0.02,
            "no PCM from drum pad {pad}"
        );
        assert_eq!(engine.cmd(r#"{"type":"silence"}"#), SSA_OK);
        engine.render(512);
    }
}

#[test]
fn instrument_gate_oneshot_choke_and_silence_follow_the_sampler_transport() {
    let engine = Engine::with_pads(2, 432, 0);
    assert!(
        engine.cmd(r#"{"type":"prepareInstruments"}"#) > 0,
        "{}",
        last_error()
    );
    engine.wait_event("instrumentKitReady");

    assert_eq!(instrument_hit(&engine, 408), SSA_OK); // Strings, MIDI 60.
    assert!(peak(&engine.render(8_192)) > 0.02);
    assert_eq!(instrument_release(&engine, 408), SSA_OK);
    engine.render(12_000);
    assert_eq!(engine.snapshot().active_voices, 0);

    assert_eq!(instrument_hit(&engine, 131), SSA_OK); // Open hi-hat.
    assert!(peak(&engine.render(2_400)) > 0.02);
    assert_eq!(instrument_release(&engine, 131), SSA_OK);
    engine.render(2_400);
    assert_eq!(engine.snapshot().active_voices, 1);
    assert_eq!(instrument_hit(&engine, 130), SSA_OK); // Closed hi-hat chokes open.
    engine.render(1_024);
    assert_eq!(engine.snapshot().active_voices, 1);

    let future = i64::try_from(engine.snapshot().frame).unwrap() + 512;
    // SAFETY: the engine is live and the scheduled position is inside the render below.
    assert_eq!(unsafe { ssa_pad_on(engine.0, 128, 1.0, future) }, SSA_OK);
    assert_eq!(engine.cmd(r#"{"type":"silence"}"#), SSA_OK);
    let silent = engine.render(2_048);
    assert!(peak(&silent) < 1e-6, "instrument PCM after silence");
    assert_eq!(engine.snapshot().active_voices, 0);
}

impl Drop for Engine {
    fn drop(&mut self) {
        // SAFETY: pointer from ssa_engine_new, freed once.
        unsafe { ssa_engine_free(self.0) };
    }
}

fn last_error() -> String {
    let mut buf = vec![0u8; 512];
    // SAFETY: buffer of 512 bytes.
    let n = unsafe { ssa_last_error(buf.as_mut_ptr().cast::<c_char>(), buf.len()) };
    let n = usize::try_from(n).unwrap().min(511);
    String::from_utf8_lossy(&buf[..n]).into_owned()
}

/// 4 s of clicks at 120 BPM (one 10 ms burst per beat) plus a quiet tone.
fn write_click_track(dir: &std::path::Path) -> std::path::PathBuf {
    let sr = 44_100u32;
    let frames = sr as usize * 4;
    let beat = sr as usize / 2;
    let mono: Vec<f32> = (0..frames)
        .map(|i| {
            let t = i as f32 / sr as f32;
            let click = if i % beat < 441 {
                0.8 * (t * 2.0 * std::f32::consts::PI * 1_000.0).sin()
            } else {
                0.0
            };
            click + 0.1 * (t * 2.0 * std::f32::consts::PI * 220.0).sin()
        })
        .collect();
    let path = dir.join("clicks.wav");
    write_wav(&path, &AudioBuffer::from_mono(sr, mono), WavFormat::Pcm16).unwrap();
    path
}

#[test]
fn version_and_abi_are_exposed() {
    // SAFETY: static NUL-terminated string.
    let v = unsafe { std::ffi::CStr::from_ptr(ssa_version()) }
        .to_str()
        .unwrap();
    assert_eq!(v, env!("CARGO_PKG_VERSION"));
    assert_eq!(ssa_abi_version(), SSA_ABI_VERSION);
}

#[test]
fn loads_a_wav_plays_it_and_reports_telemetry() {
    let dir = tempfile::tempdir().unwrap();
    let path = write_click_track(dir.path());
    let e = Engine::new(2);

    let job = e.cmd(&format!(
        r#"{{"type":"loadDeckFile","deck":0,"path":{},"bpm":120}}"#,
        serde_json::json!(path)
    ));
    assert!(job > 0, "{}", last_error());
    let loaded = e.wait_event("deckLoaded");
    assert_eq!(loaded["job"], job);
    assert_eq!(loaded["deck"], 0);
    assert!((loaded["durationSecs"].as_f64().unwrap() - 4.0).abs() < 0.01);

    for c in [
        r#"{"type":"setFader","deck":0,"value":1}"#,
        r#"{"type":"setCrossfader","value":-1}"#,
        r#"{"type":"setPfl","deck":0,"on":true}"#,
        r#"{"type":"setTempo","deck":0,"ratio":1.0}"#,
        r#"{"type":"play","deck":0}"#,
    ] {
        assert_eq!(e.cmd(c), SSA_OK, "{c}: {}", last_error());
    }
    let mut peak = 0.0f32;
    for _ in 0..40 {
        peak = e.render(1_200).iter().fold(peak, |m, s| m.max(s.abs()));
    }
    assert!(peak > 0.05, "deck should be audible, peak {peak}");

    let s = e.snapshot();
    assert_eq!(s.deck_count, 2);
    assert_eq!(s.sample_rate, 48_000);
    assert_eq!(s.running, 0);
    let d = s.decks[0];
    assert_eq!((d.loaded, d.playing, d.pfl), (1, 1, 1));
    assert!(
        d.position_secs > 0.9 && d.position_secs < 1.1,
        "{}",
        d.position_secs
    );
    assert!((d.effective_bpm - 120.0).abs() < 1e-6);
    assert_eq!(d.hot_cues, [-1.0; SSA_HOT_CUES]);
    assert!((s.crossfader + 1.0).abs() < 1e-6);
    assert!(s.frame >= 48_000);
    assert_eq!(s.decks[1].loaded, 0);
}

#[test]
fn hot_cue_and_fast_paths_reach_the_engine() {
    let dir = tempfile::tempdir().unwrap();
    let path = CString::new(write_click_track(dir.path()).to_str().unwrap()).unwrap();
    let e = Engine::new(2);
    // SAFETY: valid engine and path.
    let job = unsafe { ssa_deck_load_file(e.0, 1, path.as_ptr(), 120.0, 0.0) };
    assert!(job > 0);
    e.wait_event("deckLoaded");
    assert_eq!(e.cmd(r#"{"type":"seek","deck":1,"secs":2.0}"#), SSA_OK);
    e.render(256);
    assert_eq!(e.cmd(r#"{"type":"setHotCue","deck":1,"slot":3}"#), SSA_OK);
    e.render(256);
    let cue = e.snapshot().decks[1].hot_cues[3];
    assert!((cue - 2.0).abs() < 0.05, "{cue}");

    // SAFETY: valid engine.
    unsafe {
        assert_eq!(ssa_mixer_crossfader(e.0, 0.5), SSA_OK);
        assert_eq!(ssa_deck_jog(e.0, 1, 0.02), SSA_OK);
        assert_eq!(ssa_deck_scratch(e.0, 1, -1.0), SSA_OK);
        assert_eq!(ssa_deck_scratch_move(e.0, 1, 0.01), SSA_OK);
        assert_eq!(ssa_deck_jog(e.0, 7, 0.0), SSA_ERR_INVALID_ARGUMENT);
        assert_eq!(ssa_pad_on(e.0, 999, 1.0, -1), SSA_ERR_INVALID_ARGUMENT);
    }
    assert!((e.snapshot().crossfader - 0.5).abs() < 1e-6);
}

fn deck_ready_to_scratch(path: &std::path::Path) -> Engine {
    let e = Engine::new(1);
    assert!(
        e.cmd(&format!(
            r#"{{"type":"loadDeckFile","deck":0,"path":{},"bpm":120}}"#,
            serde_json::json!(path)
        )) > 0
    );
    e.wait_event("deckLoaded");
    assert_eq!(e.cmd(r#"{"type":"seek","deck":0,"secs":1.0}"#), SSA_OK);
    assert_eq!(e.cmd(r#"{"type":"scratchStart","deck":0}"#), SSA_OK);
    e.render(256);
    e
}

#[test]
fn scratch_deltas_track_both_directions_regardless_of_render_cadence() {
    let dir = tempfile::tempdir().unwrap();
    let path = write_click_track(dir.path());
    let one_source_frame = 1.0 / 44_100.0;

    for frames_per_move in [480, 1_440] {
        let e = deck_ready_to_scratch(&path);
        for (delta_secs, expected) in [(0.03, 1.3), (-0.03, 1.0)] {
            let mut peak = 0.0f32;
            for _ in 0..10 {
                // SAFETY: valid engine and deck.
                assert_eq!(unsafe { ssa_deck_scratch_move(e.0, 0, delta_secs) }, SSA_OK);
                peak = e
                    .render(frames_per_move)
                    .iter()
                    .fold(peak, |m, s| m.max(s.abs()));
            }
            e.render(4_800);
            let position = e.snapshot().decks[0].position_secs;
            assert!(
                (position - expected).abs() < one_source_frame,
                "{frames_per_move} rendered frames per update: expected {expected}, got {position}"
            );
            assert!(peak > 0.01, "scratch should render the source audio");
        }
    }
}

#[test]
fn scratch_stop_and_release_cancel_remaining_motion_on_a_paused_deck() {
    let dir = tempfile::tempdir().unwrap();
    let path = write_click_track(dir.path());
    let e = deck_ready_to_scratch(&path);

    for stop in [
        r#"{"type":"scratchMove","deck":0,"deltaSecs":0}"#,
        r#"{"type":"scratchEnd","deck":0}"#,
    ] {
        assert_eq!(
            e.cmd(r#"{"type":"scratchMove","deck":0,"deltaSecs":0.5}"#),
            SSA_OK
        );
        e.render(64);
        let before = e.snapshot().decks[0].position_secs;
        assert_eq!(e.cmd(stop), SSA_OK);
        let output = e.render(4_800);
        let deck = e.snapshot().decks[0];
        assert!(
            (deck.position_secs - before).abs() < 1.0 / 44_100.0,
            "{stop}"
        );
        assert_eq!(deck.playing, 0);
        assert!(
            output[2_400..].iter().all(|sample| sample.abs() < 1e-5),
            "the stopped platter must stay silent: {stop}"
        );
    }
}

#[test]
fn continuous_scratch_rate_keeps_moving_until_another_command() {
    let dir = tempfile::tempdir().unwrap();
    let path = write_click_track(dir.path());
    let e = deck_ready_to_scratch(&path);

    // SAFETY: valid engine and deck.
    assert_eq!(unsafe { ssa_deck_scratch(e.0, 0, -1.0) }, SSA_OK);
    e.render(4_800);
    let before = e.snapshot().decks[0].position_secs;
    e.render(4_800);
    let after = e.snapshot().decks[0].position_secs;
    assert!((before - after - 0.1).abs() < 1.0 / 44_100.0);
}

#[test]
fn pad_loads_region_and_triggers_at_frame() {
    let dir = tempfile::tempdir().unwrap();
    let path = write_click_track(dir.path());
    let e = Engine::new(2);
    let job = e.cmd(&format!(
        r#"{{"type":"loadPadFile","pad":17,"path":{},"startSecs":0,"endSecs":0.25}}"#,
        serde_json::json!(path)
    ));
    assert!(job > 0, "{}", last_error());
    let ev = e.wait_event("padLoaded");
    assert!((ev["durationSecs"].as_f64().unwrap() - 0.25).abs() < 1e-3);

    let frame = i64::try_from(e.snapshot().frame).unwrap() + 4_800;
    // SAFETY: valid engine.
    assert_eq!(unsafe { ssa_pad_on(e.0, 17, 1.0, frame) }, SSA_OK);
    let out = e.render(9_600);
    let first = out.iter().position(|s| s.abs() > 1e-4).unwrap();
    assert!(first >= 4_800, "pad sounded before its frame ({first})");
    assert!(e.snapshot().active_voices >= 1);
}

#[cfg(feature = "analysis")]
#[test]
fn unknown_bpm_is_analysed_and_peaks_exposed() {
    let dir = tempfile::tempdir().unwrap();
    let path = write_click_track(dir.path());
    let e = Engine::new(2);
    let job = e.cmd(&format!(
        r#"{{"type":"loadDeckFile","deck":0,"path":{}}}"#,
        serde_json::json!(path)
    ));
    assert!(job > 0);
    e.wait_event("deckLoaded");
    let a = e.wait_event("deckAnalysis");
    assert_eq!(a["deck"], 0);
    let mut rate = 0.0f64;
    // SAFETY: valid engine; null out queries the count.
    let n = unsafe { ssa_deck_peaks(e.0, 0, SSA_BAND_LOW, std::ptr::null_mut(), 0, &mut rate) };
    assert!(n > 0);
    assert!(rate > 100.0);
    let mut buf = vec![0.0f32; usize::try_from(n).unwrap()];
    // SAFETY: buffer of n floats.
    let m = unsafe {
        ssa_deck_peaks(
            e.0,
            0,
            SSA_BAND_OVERALL,
            buf.as_mut_ptr(),
            buf.len(),
            std::ptr::null_mut(),
        )
    };
    assert_eq!(m, n);
    assert!(buf.iter().any(|&v| v > 0.0));
}

#[test]
fn invalid_json_sets_error_code_and_message() {
    let e = Engine::new(2);
    assert_eq!(e.cmd("{not json"), SSA_ERR_INVALID_JSON);
    assert!(last_error().contains("invalid command"), "{}", last_error());
    assert_eq!(
        e.cmd(r#"{"type":"teleport","deck":0}"#),
        SSA_ERR_INVALID_JSON
    );
    assert_eq!(
        e.cmd(r#"{"type":"play","deck":3}"#),
        SSA_ERR_INVALID_ARGUMENT
    );
    assert!(last_error().contains("deck 3"));
    assert_eq!(
        e.cmd(r#"{"type":"sync","deck":0}"#),
        SSA_ERR_INVALID_ARGUMENT
    );
    // A success clears the message.
    assert_eq!(e.cmd(r#"{"type":"setMasterVolume","value":0.7}"#), SSA_OK);
    assert_eq!(last_error(), "");
}

#[test]
fn sync_outside_the_pitch_range_is_refused_with_a_message() {
    let dir = tempfile::tempdir().unwrap();
    let path = write_click_track(dir.path());
    let e = Engine::new(2);
    let load = |deck: u32, bpm: f64| {
        let job = e.cmd(&format!(
            r#"{{"type":"loadDeckFile","deck":{deck},"path":{},"bpm":{bpm}}}"#,
            serde_json::json!(path)
        ));
        assert!(job > 0, "{}", last_error());
        e.wait_event("deckLoaded");
        // Publish a snapshot with the new grid (the range check reads it).
        e.render(512);
    };
    load(0, 120.0);
    // Declared at 194 BPM (a doubled detection of ~97): +23,7 % after folding.
    load(1, 194.0);
    assert_eq!(e.cmd(r#"{"type":"play","deck":0}"#), SSA_OK);
    e.render(512);

    assert_eq!(
        e.cmd(r#"{"type":"sync","deck":1,"maxRange":0.08}"#),
        SSA_ERR_INVALID_ARGUMENT
    );
    assert!(last_error().contains("pitch range"), "{}", last_error());
    e.render(512);
    let d = e.snapshot().decks[1];
    assert_eq!(d.synced_to, -1);
    assert!((d.tempo - 1.0).abs() < 1e-12);

    assert_eq!(
        e.cmd(r#"{"type":"sync","deck":1,"maxRange":0}"#),
        SSA_ERR_INVALID_ARGUMENT
    );

    // Half time of the master fits: synced at 1.0 with the octave fold.
    load(1, 240.0);
    assert_eq!(
        e.cmd(r#"{"type":"sync","deck":1,"master":0,"maxRange":0.08}"#),
        SSA_OK,
        "{}",
        last_error()
    );
    e.render(512);
    let d = e.snapshot().decks[1];
    assert_eq!(d.synced_to, 0);
    assert!((d.tempo - 1.0).abs() < 1e-9, "tempo {}", d.tempo);
}

#[test]
fn missing_file_reports_load_failed() {
    let e = Engine::new(2);
    let job = e.cmd(r#"{"type":"loadDeckFile","deck":0,"path":"/nonexistent/track.flac"}"#);
    assert!(job > 0);
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(ev) = e.events().into_iter().find(|ev| ev["type"] == "loadFailed") {
            assert_eq!(ev["job"], job);
            break;
        }
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn null_pointers_return_errors_without_crashing() {
    let null = std::ptr::null::<SsaEngine>();
    let mut snap = SsaSnapshot::default();
    let json = CString::new(r#"{"type":"play","deck":0}"#).unwrap();
    // SAFETY: the API must tolerate null pointers.
    unsafe {
        assert_eq!(ssa_snapshot(null, &mut snap), SSA_ERR_NULL);
        assert_eq!(
            ssa_engine_command_json(null, json.as_ptr(), -1),
            SSA_ERR_NULL
        );
        assert_eq!(
            ssa_engine_start(null, SSA_ROUTING_MASTER_ONLY, 0, std::ptr::null()),
            SSA_ERR_NULL
        );
        assert_eq!(ssa_engine_stop(null), SSA_ERR_NULL);
        assert_eq!(ssa_pad_on(null, 0, 1.0, -1), SSA_ERR_NULL);
        assert_eq!(ssa_config_default(std::ptr::null_mut()), SSA_ERR_NULL);
        assert_eq!(ssa_poll_events(null, std::ptr::null_mut(), 0), SSA_ERR_NULL);
        ssa_engine_free(std::ptr::null_mut());
    }
    assert!(last_error().contains("null"));
    let e = Engine::new(2);
    // SAFETY: valid engine, null arguments.
    unsafe {
        assert_eq!(
            ssa_engine_command_json(e.0, std::ptr::null(), -1),
            SSA_ERR_NULL
        );
        assert_eq!(ssa_snapshot(e.0, std::ptr::null_mut()), SSA_ERR_NULL);
        assert_eq!(
            ssa_deck_load_file(e.0, 0, std::ptr::null(), 0.0, 0.0),
            SSA_ERR_NULL
        );
        assert_eq!(
            ssa_engine_start(e.0, 99, 0, std::ptr::null()),
            SSA_ERR_INVALID_ARGUMENT
        );
        assert_eq!(ssa_engine_stop(e.0), SSA_OK, "stop when stopped is a no-op");
    }
}

#[test]
fn bad_config_is_rejected() {
    let cfg = SsaConfig {
        decks: 9,
        sample_rate: 48_000,
        ..SsaConfig::default()
    };
    // SAFETY: valid config pointer.
    assert!(unsafe { ssa_engine_new(&cfg) }.is_null());
    assert!(last_error().contains("decks"));
}

#[test]
fn small_event_buffer_keeps_the_event() {
    let e = Engine::new(1);
    let job = e.cmd(r#"{"type":"loadPadFile","pad":0,"path":"/nonexistent.wav"}"#);
    assert!(job > 0);
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut tiny = [0u8; 8];
    loop {
        // SAFETY: buffer of 8 bytes.
        let n = unsafe { ssa_poll_events(e.0, tiny.as_mut_ptr().cast::<c_char>(), tiny.len()) };
        if n == SSA_ERR_BUFFER_TOO_SMALL {
            break;
        }
        assert_eq!(n, 0);
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(e.events().iter().any(|ev| ev["type"] == "loadFailed"));
}

/// Opens the real default output for half a second (run manually on a Mac with audio).
#[test]
#[ignore = "opens the default audio device"]
fn starts_and_stops_default_device() {
    let mut cfg = SsaConfig::default();
    // SAFETY: valid out pointer.
    unsafe { ssa_config_default(&mut cfg) };
    // SAFETY: valid config.
    let e = Engine(
        unsafe { ssa_engine_new(&cfg) },
        std::cell::RefCell::default(),
    );
    // SAFETY: valid engine.
    unsafe {
        assert_eq!(
            ssa_engine_start(e.0, SSA_ROUTING_MASTER_ONLY, 256, std::ptr::null()),
            SSA_OK,
            "{}",
            last_error()
        );
        assert_eq!(
            ssa_engine_start(e.0, SSA_ROUTING_MASTER_ONLY, 256, std::ptr::null()),
            SSA_ERR_ALREADY_RUNNING
        );
    }
    std::thread::sleep(Duration::from_millis(500));
    let s = e.snapshot();
    assert_eq!(s.running, 1);
    assert!(s.frame > 0, "device should be rendering");
    let mut info = SsaOutputInfo::default();
    // SAFETY: valid engine and out.
    unsafe {
        assert_eq!(ssa_output_info(e.0, &mut info), SSA_OK);
        assert_eq!(ssa_engine_stop(e.0), SSA_OK, "{}", last_error());
        // Restart after stop must find the engine back home.
        assert_eq!(
            ssa_engine_start(e.0, SSA_ROUTING_MASTER_ONLY, 0, std::ptr::null()),
            SSA_OK,
            "{}",
            last_error()
        );
        assert_eq!(ssa_engine_stop(e.0), SSA_OK);
    }
    assert_eq!(info.running, 1);
    assert!(info.channels >= 1);
}
