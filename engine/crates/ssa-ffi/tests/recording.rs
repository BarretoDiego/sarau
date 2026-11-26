//! Master recording through the C ABI: the WAV must hold exactly what was rendered.
#![allow(unsafe_code, clippy::unwrap_used, clippy::expect_used, missing_docs)]

use std::ffi::{CString, c_char};
use std::path::Path;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use ssa_dsp::AudioBuffer;
use ssa_ffi::*;
use ssa_media::{WavFormat, decode_file, write_wav};

const SR: u32 = 48_000;
const BLOCK: usize = 512;
/// 24-bit quantisation error is at most half an LSB (2^-24); allow a little more.
const LSB_TOLERANCE: f32 = 1.5 / 8_388_608.0;

struct Engine(*mut SsaEngine);

impl Drop for Engine {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: created by `ssa_engine_new`, freed once.
            unsafe { ssa_engine_free(self.0) };
        }
    }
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
        cfg.max_block = BLOCK as u32;
        cfg.stretch_quality = SSA_STRETCH_ECONOMY;
        // SAFETY: valid config.
        let p = unsafe { ssa_engine_new(&cfg) };
        assert!(!p.is_null(), "{}", last_error());
        Self(p)
    }

    fn try_cmd(&self, command: &Value) -> i32 {
        let c = CString::new(command.to_string()).unwrap();
        // SAFETY: valid engine and string.
        unsafe { ssa_engine_command_json(self.0, c.as_ptr(), -1) }
    }

    fn cmd(&self, command: &Value) -> i32 {
        let rc = self.try_cmd(command);
        assert!(rc >= 0, "{command}: {}", last_error());
        rc
    }

    /// One engine block; returns `(left, right)` of the master.
    fn render(&self) -> (Vec<f32>, Vec<f32>) {
        let mut l = vec![0.0f32; BLOCK];
        let mut r = vec![0.0f32; BLOCK];
        // SAFETY: valid engine, two buffers of BLOCK floats, null cue buses allowed.
        let rc = unsafe {
            ssa_engine_render(
                self.0,
                l.as_mut_ptr(),
                r.as_mut_ptr(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                BLOCK,
            )
        };
        assert_eq!(rc, SSA_OK, "{}", last_error());
        (l, r)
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

    /// Waits for an event, rendering `render` blocks per poll (0 = never render).
    fn wait(&self, kind: &str, render: bool) -> Value {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            if let Some(e) = self.events().into_iter().find(|e| e["type"] == kind) {
                return e;
            }
            assert!(Instant::now() < deadline, "timed out waiting for {kind}");
            if render {
                self.render();
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

/// A sustained chord on two pads, so the master is busy and stereo-panned.
fn play_chord(engine: &Engine, dir: &Path) {
    for (pad, hz, pan) in [(0, 220.0, -0.6), (1, 331.0, 0.7)] {
        let frames = SR as usize * 4;
        let mono = (0..frames)
            .map(|i| (0.4 * (std::f64::consts::TAU * hz * i as f64 / f64::from(SR)).sin()) as f32)
            .collect();
        let path = dir.join(format!("tone{pad}.wav"));
        write_wav(&path, &AudioBuffer::from_mono(SR, mono), WavFormat::Float32).unwrap();
        engine.cmd(&json!({"type":"loadPadFile","pad":pad,"path":path}));
        engine.wait("padLoaded", true);
        engine.cmd(&json!({"type":"setPadParams","pad":pad,"params":{"pan":pan,"mode":"gate"}}));
        engine.cmd(&json!({"type":"padOn","pad":pad,"velocity":1.0}));
    }
}

fn assert_same(decoded: &AudioBuffer, left: &[f32], right: &[f32]) {
    assert_eq!(decoded.sample_rate, SR);
    assert_eq!(decoded.frames(), left.len());
    let mut worst = 0f32;
    for (a, b) in decoded
        .left
        .iter()
        .zip(left)
        .chain(decoded.right.iter().zip(right))
    {
        worst = worst.max((a - b).abs());
    }
    assert!(
        worst <= LSB_TOLERANCE,
        "recording differs from the render by {worst}"
    );
    assert!(left.iter().any(|v| v.abs() > 0.1), "the render is silent");
}

#[test]
fn recording_holds_exactly_the_rendered_master() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::new();
    play_chord(&engine, dir.path());
    engine.render();
    let path = dir.path().join("takes/set.wav");
    let job = engine.cmd(&json!({"type":"recordStart","path":path,"format":"wav24"}));
    let started = engine.wait("recordStarted", false);
    assert_eq!(
        (started["job"].as_i64(), started["path"].as_str()),
        (Some(i64::from(job)), path.to_str())
    );
    let (mut left, mut right) = (Vec::new(), Vec::new());
    // ~2.1 s, with pauses so the writer drains while the engine keeps rendering.
    for i in 0..200 {
        let (l, r) = engine.render();
        left.extend(l);
        right.extend(r);
        if i % 50 == 0 {
            std::thread::sleep(Duration::from_millis(20));
        }
    }
    assert_eq!(engine.cmd(&json!({"type":"recordStop"})), job);
    // This block is after the stop: not in the file.
    engine.render();
    let stopped = engine.wait("recordStopped", true);
    assert_eq!(stopped["overruns"], 0);
    assert_eq!(stopped["frames"].as_u64(), Some(left.len() as u64));
    assert!(
        (stopped["durationSecs"].as_f64().unwrap() - left.len() as f64 / f64::from(SR)).abs()
            < 1e-9
    );
    assert_eq!(
        stopped["bytes"].as_u64(),
        Some(std::fs::metadata(&path).unwrap().len())
    );
    assert_same(&decode_file(&path).unwrap(), &left, &right);
}

#[test]
fn stop_works_without_rendering_and_a_new_take_can_follow() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::new();
    play_chord(&engine, dir.path());
    let first = dir.path().join("a.wav");
    engine.cmd(&json!({"type":"recordStart","path":first,"format":"wav"}));
    let (l, r) = engine.render();
    // Output stopped (nothing renders): the writer finishes on its own after the grace time.
    engine.cmd(&json!({"type":"recordStop"}));
    let stopped = engine.wait("recordStopped", false);
    assert_eq!(stopped["frames"], BLOCK);
    assert_same(&decode_file(&first).unwrap(), &l, &r);

    let second = dir.path().join("b.wav");
    engine.cmd(&json!({"type":"recordStart","path":second}));
    let (l, r) = engine.render();
    engine.cmd(&json!({"type":"recordStop"}));
    engine.render();
    engine.wait("recordStopped", true);
    assert_same(&decode_file(&second).unwrap(), &l, &r);
}

#[test]
fn freeing_the_engine_finalises_the_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("crash.wav");
    let (mut left, mut right) = (Vec::new(), Vec::new());
    {
        let engine = Engine::new();
        play_chord(&engine, dir.path());
        engine.cmd(&json!({"type":"recordStart","path":path}));
        for _ in 0..40 {
            let (l, r) = engine.render();
            left.extend(l);
            right.extend(r);
        }
    }
    assert_same(&decode_file(&path).unwrap(), &left, &right);
}

#[test]
fn bad_recording_requests_are_refused() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::new();
    assert_eq!(
        engine.try_cmd(&json!({"type":"recordStop"})),
        SSA_ERR_INVALID_ARGUMENT
    );
    let flac = dir.path().join("x.flac");
    assert_eq!(
        engine.try_cmd(&json!({"type":"recordStart","path":flac,"format":"flac"})),
        SSA_ERR_INVALID_ARGUMENT
    );
    assert!(last_error().contains("wav24"));
    let a = dir.path().join("a.wav");
    engine.cmd(&json!({"type":"recordStart","path":a}));
    let b = dir.path().join("b.wav");
    assert_eq!(
        engine.try_cmd(&json!({"type":"recordStart","path":b})),
        SSA_ERR_BUSY
    );
    assert_eq!(
        engine.try_cmd(&json!({"type":"recordStart","path":"/nonexistent-root/x/y.wav"})),
        SSA_ERR_BUSY
    );
    engine.cmd(&json!({"type":"recordStop"}));
    assert_eq!(
        engine.try_cmd(&json!({"type":"recordStart","path":"/dev/null/x.wav"})),
        SSA_ERR_MEDIA
    );
}

#[test]
fn a_new_take_never_overwrites_an_existing_file() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::new();
    let path = dir.path().join("take.wav");
    std::fs::write(&path, b"earlier take").unwrap();
    assert_eq!(
        engine.try_cmd(&json!({"type":"recordStart","path":path})),
        SSA_ERR_MEDIA
    );
    assert!(last_error().contains("exists"), "{}", last_error());
    assert_eq!(std::fs::read(&path).unwrap(), b"earlier take");
    // The refusal leaves the recorder free.
    let other = dir.path().join("take-2.wav");
    engine.cmd(&json!({"type":"recordStart","path":other}));
    engine.cmd(&json!({"type":"recordStop"}));
    engine.wait("recordStopped", true);
}

#[test]
fn stop_reason_and_job_are_echoed() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::new();
    let first = dir.path().join("user.wav");
    let job = engine.cmd(&json!({"type":"recordStart","path":first}));
    engine.render();
    assert_eq!(engine.cmd(&json!({"type":"recordStop"})), job);
    let stopped = engine.wait("recordStopped", true);
    assert_eq!(
        (stopped["job"].as_i64(), stopped["reason"].as_str()),
        (Some(i64::from(job)), Some("user"))
    );
    assert_eq!(stopped["limitReached"], false);

    let second = dir.path().join("background.wav");
    let job = engine.cmd(&json!({"type":"recordStart","path":second}));
    engine.render();
    assert_eq!(
        engine.cmd(&json!({"type":"recordStop","reason":"background"})),
        job
    );
    let stopped = engine.wait("recordStopped", true);
    assert_eq!(
        (
            stopped["job"].as_i64(),
            stopped["path"].as_str(),
            stopped["reason"].as_str()
        ),
        (Some(i64::from(job)), second.to_str(), Some("background"))
    );
    assert_eq!(
        engine.try_cmd(&json!({"type":"recordStop","reason":"nap"})),
        SSA_ERR_INVALID_JSON
    );
}

/// Records through a real device while the route changes twice (run manually on a Mac).
#[test]
#[ignore = "opens the default audio device"]
fn recording_survives_output_restarts() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::new();
    play_chord(&engine, dir.path());
    let path = dir.path().join("live.wav");
    engine.cmd(&json!({"type":"recordStart","path":path}));
    // SAFETY: valid engine.
    let rc = unsafe { ssa_engine_start(engine.0, SSA_ROUTING_MASTER_ONLY, 256, std::ptr::null()) };
    assert_eq!(rc, SSA_OK, "{}", last_error());
    std::thread::sleep(Duration::from_millis(400));
    engine.cmd(&json!({"type":"setCueRouting","routing":"splitMono"}));
    std::thread::sleep(Duration::from_millis(400));
    engine.cmd(&json!({"type":"setCueRouting","routing":"masterOnly"}));
    std::thread::sleep(Duration::from_millis(400));
    engine.cmd(&json!({"type":"recordStop"}));
    let stopped = engine.wait("recordStopped", false);
    // SAFETY: valid engine.
    assert_eq!(unsafe { ssa_engine_stop(engine.0) }, SSA_OK);
    assert_eq!(stopped["overruns"], 0);
    let decoded = decode_file(&path).unwrap();
    assert_eq!(decoded.frames() as u64, stopped["frames"].as_u64().unwrap());
    assert!(decoded.duration_secs() > 0.9, "{}", decoded.duration_secs());
    assert!(decoded.left.iter().any(|v| v.abs() > 0.1));
}
