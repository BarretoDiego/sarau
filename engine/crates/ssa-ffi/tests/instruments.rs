//! Acervo instrument zones and the library preview through the C ABI (offline render).
#![allow(unsafe_code, clippy::unwrap_used, clippy::expect_used, missing_docs)]

use std::cell::RefCell;
use std::ffi::{CString, c_char};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use ssa_dsp::AudioBuffer;
use ssa_ffi::*;
use ssa_media::{WavFormat, write_wav};

const SR: u32 = 48_000;
const PIANO: u32 = 144;
const DRUMS: u32 = 128;

struct Engine(*mut SsaEngine, RefCell<Vec<Value>>);

impl Drop for Engine {
    fn drop(&mut self) {
        // SAFETY: created by `ssa_engine_new`, freed once.
        unsafe { ssa_engine_free(self.0) };
    }
}

struct Out {
    master: Vec<f32>,
    cue: Vec<f32>,
}

fn last_error() -> String {
    let mut buf = vec![0u8; 512];
    // SAFETY: buffer of `buf.len()` bytes.
    let n = unsafe { ssa_last_error(buf.as_mut_ptr().cast::<c_char>(), buf.len()) };
    String::from_utf8_lossy(&buf[..usize::try_from(n).unwrap().min(buf.len() - 1)]).into_owned()
}

impl Engine {
    fn new() -> Self {
        let mut cfg = SsaConfig::default();
        // SAFETY: valid out pointer.
        assert_eq!(unsafe { ssa_config_default(&mut cfg) }, SSA_OK);
        cfg.sample_rate = SR;
        cfg.decks = 2;
        cfg.pads = 432;
        cfg.max_block = 512;
        cfg.stretch_quality = SSA_STRETCH_ECONOMY;
        // SAFETY: valid config.
        let p = unsafe { ssa_engine_new(&cfg) };
        assert!(!p.is_null(), "{}", last_error());
        Self(p, RefCell::default())
    }

    fn cmd(&self, command: &Value) -> i32 {
        let c = CString::new(command.to_string()).unwrap();
        // SAFETY: valid engine and string.
        let rc = unsafe { ssa_engine_command_json(self.0, c.as_ptr(), -1) };
        assert!(rc >= 0, "{command}: {}", last_error());
        rc
    }

    fn render(&self, frames: usize) -> Out {
        let mut ml = vec![0.0f32; frames];
        let mut mr = vec![0.0f32; frames];
        let mut cl = vec![0.0f32; frames];
        let mut cr = vec![0.0f32; frames];
        // SAFETY: valid engine and four buffers of `frames` floats.
        let rc = unsafe {
            ssa_engine_render(
                self.0,
                ml.as_mut_ptr(),
                mr.as_mut_ptr(),
                cl.as_mut_ptr(),
                cr.as_mut_ptr(),
                frames,
            )
        };
        assert_eq!(rc, SSA_OK, "{}", last_error());
        Out {
            master: ml,
            cue: cl,
        }
    }

    fn render_secs(&self, secs: f64) -> Out {
        self.render((secs * f64::from(SR)) as usize)
    }

    fn events(&self) -> Vec<Value> {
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

    /// Pumps the engine (a few ms per poll) until an event matching `pred` arrives.
    fn wait(&self, what: &str, pred: impl Fn(&Value) -> bool) -> Value {
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            let fresh = self.events();
            self.1.borrow_mut().extend(fresh);
            let mut backlog = self.1.borrow_mut();
            if let Some(i) = backlog.iter().position(&pred) {
                return backlog.remove(i);
            }
            assert!(
                !backlog
                    .iter()
                    .any(|e| e["type"] == "instrumentVoiceFailed" && what != "failed"),
                "{backlog:?}"
            );
            drop(backlog);
            assert!(Instant::now() < deadline, "timed out waiting for {what}");
            self.render(256);
            std::thread::sleep(Duration::from_millis(2));
        }
    }

    fn wait_job(&self, kind: &str, job: i32) -> Value {
        self.wait(kind, |e| e["type"] == kind && e["job"] == job)
    }

    fn note(&self, pad: u32, secs: f64) -> Out {
        self.cmd(&json!({"type":"padOn","pad":pad,"velocity":1.0}));
        let out = self.render_secs(secs);
        self.cmd(&json!({"type":"padOff","pad":pad}));
        // Let the gate release (≤ 400 ms) die away.
        self.render_secs(0.6);
        out
    }
}

fn tone(path: &Path, hz: f64, amplitude: f64, secs: f64) -> PathBuf {
    let frames = (secs * f64::from(SR)) as usize;
    let mono = (0..frames)
        .map(|i| (amplitude * (std::f64::consts::TAU * hz * i as f64 / f64::from(SR)).sin()) as f32)
        .collect();
    write_wav(path, &AudioBuffer::from_mono(SR, mono), WavFormat::Float32).unwrap();
    path.to_path_buf()
}

fn midi_hz(note: f64) -> f64 {
    440.0 * 2f64.powf((note - 69.0) / 12.0)
}

/// Frequency from positive-going zero crossings over the steady middle of `x`.
fn frequency(x: &[f32]) -> f64 {
    let x = &x[x.len() / 5..x.len() * 4 / 5];
    let crossings: Vec<usize> = x
        .windows(2)
        .enumerate()
        .filter(|(_, w)| w[0] <= 0.0 && w[1] > 0.0)
        .map(|(i, _)| i)
        .collect();
    let (first, last) = (crossings[0], *crossings.last().unwrap());
    (crossings.len() - 1) as f64 * f64::from(SR) / (last - first) as f64
}

fn peak(x: &[f32]) -> f32 {
    x.iter().fold(0.0, |m, v| m.max(v.abs()))
}

fn assert_hz(x: &[f32], expected: f64) {
    let f = frequency(x);
    assert!(
        (f / expected - 1.0).abs() < 0.01,
        "got {f:.2} Hz, want {expected:.2}"
    );
}

fn piano_pad(note: u32) -> u32 {
    PIANO + note - 36
}

/// Three zones with distinct levels, so the zone that sounded is identifiable.
fn three_zones(dir: &Path) -> Value {
    let zone = |name: &str, root: u8, level: f64, lo: u8, hi: u8| {
        let path = tone(&dir.join(name), midi_hz(f64::from(root)), level, 2.0);
        json!({"path": path, "lokey": lo, "hikey": hi, "rootKey": root, "lovel": 1, "hivel": 127, "tuneCents": 0, "gainDb": 0})
    };
    json!([
        zone("c3.wav", 48, 0.2, 46, 50),
        zone("c4.wav", 60, 0.4, 58, 62),
        zone("c5.wav", 72, 0.6, 70, 74),
    ])
}

fn load(engine: &Engine, voice: &str, zones: &Value) -> Value {
    let job = engine.cmd(&json!({"type":"loadInstrumentZones","voice":voice,"zones":zones}));
    engine.wait_job("instrumentVoiceReady", job)
}

#[test]
fn zones_pitch_notes_inside_and_outside_their_ranges() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::new();
    let ready = load(&engine, "piano", &three_zones(dir.path()));
    assert_eq!(
        (ready["voice"].as_str(), ready["zones"].as_u64()),
        (Some("piano"), Some(3))
    );
    assert_eq!(ready["pads"], 48);
    assert_eq!(ready["files"], 3);

    // Inside a zone, a semitone above its root: shifted up, at the zone's level.
    let inside = engine.note(piano_pad(61), 0.5);
    assert_hz(&inside.master, midi_hz(61.0));
    // Outside every zone: the nearest root (60, not 72) is shifted +4.
    let outside = engine.note(piano_pad(64), 0.5);
    assert_hz(&outside.master, midi_hz(64.0));
    let low = engine.note(piano_pad(36), 0.5);
    assert_hz(&low.master, midi_hz(36.0));
    let (p_low, p_mid) = (peak(&low.master), peak(&outside.master));
    assert!(
        p_mid > p_low * 1.6 && p_mid < p_low * 2.4,
        "{p_low} vs {p_mid}"
    );
    let top = engine.note(piano_pad(83), 0.5);
    assert_hz(&top.master, midi_hz(83.0));
    assert!(
        peak(&top.master) > p_mid * 1.3,
        "top note must use the loudest (C5) zone"
    );
}

/// The Sound tweak (`docs/instrument-zones.md` §2): the app's `setPadParams` carries only the
/// user's offsets (shared fixture, also checked by the app tests), so the zone's own shift and
/// `gainDb` apply exactly once.
#[test]
fn sound_tweak_on_acervo_zones_applies_shift_and_gain_once() {
    let fixture: Value = serde_json::from_str(
        &std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("tests/fixtures/zone-selection/tweak-offsets.json"),
        )
        .unwrap(),
    )
    .unwrap();
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::new();
    let amplitude = 0.5;
    let root = fixture["zone"]["rootKey"].as_f64().unwrap();
    let sample = tone(&dir.path().join("z.wav"), midi_hz(root), amplitude, 2.0);
    let mut zone = fixture["zone"].clone();
    zone["path"] = json!(sample);
    // A 0 dB zone at its root gives the bus level to compare against.
    let reference = tone(&dir.path().join("ref.wav"), midi_hz(71.0), amplitude, 2.0);
    let reference = json!({"path": reference, "lokey": 70, "hikey": 72, "rootKey": 71});
    load(
        &engine,
        fixture["voice"].as_str().unwrap(),
        &json!([zone, reference]),
    );
    let pad = u32::try_from(fixture["pad"].as_u64().unwrap()).unwrap();
    let note = fixture["note"].as_f64().unwrap();
    assert_eq!(pad, piano_pad(note as u32));

    let unity = f64::from(peak(&engine.note(piano_pad(71), 0.5).master));
    let zone_gain = 10f64.powf(fixture["zone"]["gainDb"].as_f64().unwrap() / 20.0);
    let before = engine.note(pad, 0.5);
    assert_hz(&before.master, midi_hz(note));
    let p0 = f64::from(peak(&before.master));
    assert!(
        (p0 / (unity * zone_gain) - 1.0).abs() < 0.03,
        "untweaked level {p0} vs 0 dB {unity}"
    );

    engine.cmd(&json!({"type":"setPadParams","pad":pad,"params":fixture["setPadParams"]}));
    let after = engine.note(pad, 0.5);
    // Exactly one semitone above the sample (root 37 → note 38), not two.
    assert_hz(&after.master, midi_hz(root + 1.0));
    let volume = fixture["tweak"]["volume"].as_f64().unwrap();
    let p1 = f64::from(peak(&after.master));
    // −6 dB once, times the user's 0.8.
    assert!(
        (p1 / (unity * zone_gain * volume) - 1.0).abs() < 0.03,
        "tweaked level {p1}, want {}",
        unity * zone_gain * volume
    );
}

#[test]
fn drums_map_gm_notes_and_keep_the_synth_for_missing_pieces() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::new();
    let kit = engine.cmd(&json!({"type":"prepareInstruments"}));
    engine.wait_job("instrumentKitReady", kit);
    let synth_kick = engine.note(DRUMS, 0.3);
    let kick = tone(&dir.path().join("kick.wav"), 100.0, 0.5, 1.0);
    let snare = tone(&dir.path().join("snare.wav"), 400.0, 0.5, 1.0);
    let rim = tone(&dir.path().join("rim.wav"), 700.0, 0.5, 1.0);
    let ready = load(
        &engine,
        "drums",
        &json!([
            {"path": kick, "lokey": 35, "hikey": 36, "rootKey": 36},
            {"path": snare, "lokey": 38, "hikey": 38, "rootKey": 38},
            {"path": rim, "lokey": 37, "hikey": 37, "rootKey": 37},
        ]),
    );
    assert_eq!(ready["pads"], 3);
    assert_hz(&engine.note(DRUMS, 0.4).master, 100.0);
    assert_hz(&engine.note(DRUMS + 1, 0.4).master, 400.0);
    // No clap (39): the rim (37) takes the clap pad.
    assert_hz(&engine.note(DRUMS + 6, 0.4).master, 700.0);
    // Closed hat has no zone: still the synthesised one.
    assert!(peak(&engine.note(DRUMS + 2, 0.1).master) > 0.05);

    // Reset: the synthesised kick is back.
    let job = engine.cmd(&json!({"type":"resetInstrumentVoice","voice":"drums"}));
    engine.wait_job("instrumentVoiceReset", job);
    let again = engine.note(DRUMS, 0.3);
    let diff = synth_kick
        .master
        .iter()
        .zip(&again.master)
        .fold(0f32, |m, (a, b)| m.max((a - b).abs()));
    assert!(diff < 1e-3, "reset kick differs from the synth by {diff}");
}

#[test]
fn reset_restores_the_synthesised_voice() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::new();
    load(&engine, "piano", &three_zones(dir.path()));
    let sampled = engine.note(piano_pad(60), 0.3);
    let job = engine.cmd(&json!({"type":"resetInstrumentVoice","voice":"piano"}));
    let reset = engine.wait_job("instrumentVoiceReset", job);
    assert_eq!(reset["voice"], "piano");
    let synth = engine.note(piano_pad(60), 0.3);
    assert!(
        peak(&synth.master) > 0.05,
        "synth voice is silent after reset"
    );
    let diff = sampled
        .master
        .iter()
        .zip(&synth.master)
        .fold(0f32, |m, (a, b)| m.max((a - b).abs()));
    assert!(diff > 0.05, "reset did not change the sound ({diff})");
}

#[test]
fn a_newer_load_supersedes_an_older_one_for_the_same_voice() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::new();
    // A slow first load: many long files.
    let slow: Vec<Value> = (0..24)
        .map(|i| {
            let root = 36 + 2 * i;
            let path = tone(&dir.path().join(format!("slow{i}.wav")), 220.0, 0.3, 6.0);
            json!({"path": path, "lokey": root, "hikey": root + 1, "rootKey": root})
        })
        .collect();
    let fast = tone(&dir.path().join("fast.wav"), midi_hz(60.0), 0.4, 1.0);
    let first = engine.cmd(&json!({"type":"loadInstrumentZones","voice":"strings","zones":slow}));
    let second = engine.cmd(&json!({
        "type":"loadInstrumentZones","voice":"strings",
        "zones":[{"path": fast, "lokey": 0, "hikey": 127, "rootKey": 60}],
    }));
    let superseded = engine.wait_job("loadSuperseded", first);
    assert_eq!(
        (superseded["target"].as_str(), superseded["voice"].as_str()),
        (Some("instrument"), Some("strings"))
    );
    engine.wait_job("instrumentVoiceReady", second);
    // Only the second load sounds: note 67 is 60 shifted +7 (the slow zones are all 220 Hz).
    let strings_67 = PIANO + 5 * 48 + 67 - 36;
    assert_hz(&engine.note(strings_67, 0.5).master, midi_hz(67.0));
    assert!(
        !engine
            .1
            .borrow()
            .iter()
            .any(|e| e["job"] == first && e["type"] == "instrumentVoiceReady")
    );
}

#[test]
fn missing_zone_file_reports_the_voice_failure() {
    let engine = Engine::new();
    let job = engine.cmd(&json!({
        "type":"loadInstrumentZones","voice":"bass",
        "zones":[{"path":"/nonexistent/zone.flac","lokey":0,"hikey":127,"rootKey":40}],
    }));
    let failed = engine.wait("failed", |e| {
        e["type"] == "instrumentVoiceFailed" && e["job"] == job
    });
    assert_eq!(failed["voice"], "bass");
    assert!(failed["message"].as_str().unwrap().contains("zone.flac"));
}

#[test]
fn preview_plays_on_master_and_cue_and_a_new_one_cuts_it() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::new();
    let a = tone(&dir.path().join("a.wav"), 440.0, 0.5, 3.0);
    let b = tone(&dir.path().join("b.wav"), 660.0, 0.5, 3.0);
    // The pads volume does not touch the preview.
    engine.cmd(&json!({"type":"setPadsVolume","value":0.0}));
    let first = engine.cmd(&json!({"type":"previewPlay","path":a}));
    engine.wait_job("previewStarted", first);
    let out = engine.render_secs(0.3);
    assert_hz(&out.master, 440.0);
    assert_hz(&out.cue, 440.0);

    let second = engine.cmd(&json!({"type":"previewPlay","path":b,"startSecs":1.0,"maxSecs":0.5}));
    let started = engine.wait_job("previewStarted", second);
    assert!((started["durationSecs"].as_f64().unwrap() - 0.5).abs() < 0.01);
    let cut = engine.wait_job("previewEnded", first);
    assert_eq!(cut["reason"], "stopped");
    engine.render_secs(0.06);
    let out = engine.render_secs(0.2);
    assert_hz(&out.master, 660.0);
    let ended = engine.wait_job("previewEnded", second);
    assert_eq!(ended["reason"], "end");
    assert!(peak(&engine.render_secs(0.1).master) < 1e-4);

    let third = engine.cmd(&json!({"type":"previewPlay","path":a}));
    engine.wait_job("previewStarted", third);
    assert_eq!(engine.cmd(&json!({"type":"previewStop"})), 0);
    assert_eq!(engine.wait_job("previewEnded", third)["reason"], "stopped");
    engine.render_secs(0.1);
    assert!(peak(&engine.render_secs(0.1).master) < 1e-4);

    let broken = engine.cmd(&json!({"type":"previewPlay","path":"/nonexistent.wav"}));
    let error = engine.wait_job("previewEnded", broken);
    assert_eq!(error["reason"], "error");
    assert!(error["message"].as_str().is_some());
}

#[test]
fn zone_loads_need_the_instrument_pads() {
    let mut cfg = SsaConfig::default();
    // SAFETY: valid out pointer.
    assert_eq!(unsafe { ssa_config_default(&mut cfg) }, SSA_OK);
    cfg.sample_rate = SR;
    // SAFETY: valid config.
    let p = unsafe { ssa_engine_new(&cfg) };
    let engine = Engine(p, RefCell::default());
    let c = CString::new(
        json!({"type":"loadInstrumentZones","voice":"piano","zones":[{"path":"/a.wav","lokey":0,"hikey":127,"rootKey":60}]})
            .to_string(),
    )
    .unwrap();
    // SAFETY: valid engine and string.
    let rc = unsafe { ssa_engine_command_json(engine.0, c.as_ptr(), -1) };
    assert_eq!(rc, SSA_ERR_INVALID_ARGUMENT);
    assert!(last_error().contains("432"));
    // The preview works on any engine.
    let c = CString::new(r#"{"type":"previewStop"}"#).unwrap();
    // SAFETY: valid engine and string.
    assert_eq!(
        unsafe { ssa_engine_command_json(engine.0, c.as_ptr(), -1) },
        SSA_OK
    );
}

#[test]
fn drum_pieces_from_the_server_beat_gm_notes_and_rotate_round_robin() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::new();
    let t = |name: &str, hz: f64| tone(&dir.path().join(name), hz, 0.5, 0.5);
    // MuldjordKit-like layout: kick on 48/49, snare on 50/51 (GM 50 would be a rack tom).
    let zones = json!([
        {"path": t("kick.wav", 90.0), "lokey": 48, "hikey": 49, "rootKey": 48, "piece": "kick"},
        {"path": t("snare1.wav", 300.0), "lokey": 50, "hikey": 51, "rootKey": 50, "piece": "snare",
         "seqPosition": 1, "seqLength": 2},
        {"path": t("snare2.wav", 500.0), "lokey": 50, "hikey": 51, "rootKey": 50, "piece": "snare",
         "seqPosition": 2, "seqLength": 2},
        {"path": t("ride.wav", 800.0), "lokey": 36, "hikey": 36, "rootKey": 36, "piece": "ride"},
    ]);
    let ready = load(&engine, "drums", &zones);
    assert_eq!(
        (ready["pads"].as_u64(), ready["roundRobin"].as_u64()),
        (Some(2), Some(2))
    );
    // The kick is the `kick` zone at its root, not the `ride` zone sitting on GM 36.
    assert_hz(&engine.note(DRUMS, 0.3).master, 90.0);
    let hits: Vec<f64> = (0..4)
        .map(|_| frequency(&engine.note(DRUMS + 1, 0.3).master))
        .collect();
    for (hit, want) in hits.iter().zip([300.0, 500.0, 300.0, 500.0]) {
        assert!((hit / want - 1.0).abs() < 0.01, "{hits:?}");
    }
}

#[test]
fn sustain_loop_holds_a_short_sample_while_the_key_is_down() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::new();
    let path = tone(&dir.path().join("pad.wav"), midi_hz(60.0), 0.4, 0.4);
    load(
        &engine,
        "strings",
        &json!([{"path": path, "lokey": 0, "hikey": 127, "rootKey": 60,
                 "loopMode": "loop_sustain", "loopStart": 4_800, "loopEnd": 14_400}]),
    );
    let pad = PIANO + 5 * 48 + 60 - 36;
    engine.cmd(&json!({"type":"padOn","pad":pad,"velocity":1.0}));
    let held = engine.render_secs(1.5);
    // Still at full level after three times the sample length, at the right pitch.
    let tail = &held.master[held.master.len() - 12_000..];
    assert!(peak(tail) > 0.15, "the loop stopped: {}", peak(tail));
    assert_hz(tail, midi_hz(60.0));
    engine.cmd(&json!({"type":"padOff","pad":pad}));
    engine.render_secs(0.6);
    assert!(peak(&engine.render_secs(0.1).master) < 1e-4);
}
