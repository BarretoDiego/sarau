//! Live-coding glue: pattern helpers and frame-accurate scheduling into an offline engine.
#![allow(unsafe_code, clippy::unwrap_used, clippy::expect_used, missing_docs)]

use std::ffi::{CStr, CString, c_char};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use ssa_dsp::AudioBuffer;
use ssa_ffi::*;
use ssa_media::{WavFormat, write_wav};

const SR: u32 = 48_000;
/// 0.5 cycles per second at 48 kHz.
const FRAMES_PER_CYCLE: u64 = 96_000;

fn owned(p: *mut c_char) -> String {
    assert!(!p.is_null(), "{}", last_error());
    // SAFETY: non-null string returned by the library.
    let s = unsafe { CStr::from_ptr(p) }.to_str().unwrap().to_owned();
    // SAFETY: freed once.
    unsafe { ssa_string_free(p) };
    s
}

fn last_error() -> String {
    let mut buf = vec![0u8; 512];
    // SAFETY: 512-byte buffer.
    let n = unsafe { ssa_last_error(buf.as_mut_ptr().cast(), buf.len()) };
    String::from_utf8_lossy(&buf[..usize::try_from(n).unwrap().min(511)]).into_owned()
}

fn c(s: &str) -> CString {
    CString::new(s).unwrap()
}

fn mini_doc(src: &str) -> Value {
    // SAFETY: valid string.
    let out: Value =
        serde_json::from_str(&owned(unsafe { ssa_pattern_parse_mini(c(src).as_ptr()) })).unwrap();
    assert_eq!(out["ok"], true, "{out}");
    out["ast"].clone()
}

/// `s("<mini>")` as a pattern document.
fn s_doc(src: &str) -> String {
    let root = mini_doc(src)["root"].clone();
    json!({"schema": 1, "root": {"type": "control", "name": "s", "value": root}}).to_string()
}

#[test]
fn validate_query_parse_and_print() {
    let doc = s_doc("bd*4");
    // SAFETY: valid strings throughout.
    unsafe {
        assert_eq!(ssa_pattern_validate(c(&doc).as_ptr()), SSA_OK);
        assert_eq!(
            ssa_pattern_validate(c(r#"{"schema":9,"root":{"type":"silence"}}"#).as_ptr()),
            SSA_ERR_INVALID_JSON
        );
        assert!(last_error().contains("schema"), "{}", last_error());
        assert_eq!(ssa_pattern_validate(std::ptr::null()), SSA_ERR_NULL);
    }
    // SAFETY: valid strings.
    let haps: Vec<Value> = serde_json::from_str(&owned(unsafe {
        ssa_pattern_query(c(&doc).as_ptr(), c("0").as_ptr(), c("1").as_ptr(), 1)
    }))
    .unwrap();
    let starts: Vec<&str> = haps
        .iter()
        .map(|h| h["whole"]["begin"].as_str().unwrap())
        .collect();
    assert_eq!(starts, ["0", "1/4", "1/2", "3/4"]);
    assert_eq!(haps[1]["whole"]["end"], "1/2");
    assert_eq!(haps[0]["value"]["s"], "bd");
    assert_eq!(haps[0]["locations"][0], json!({"start": 0, "end": 2}));
    // Exact rational windows.
    // SAFETY: valid strings.
    let haps: Vec<Value> = serde_json::from_str(&owned(unsafe {
        ssa_pattern_query(c(&doc).as_ptr(), c("1/8").as_ptr(), c("3/8").as_ptr(), 1)
    }))
    .unwrap();
    assert_eq!(haps.len(), 1);
    // SAFETY: invalid fraction → null + message.
    assert!(
        unsafe { ssa_pattern_query(c(&doc).as_ptr(), c("x/0").as_ptr(), c("1").as_ptr(), 1) }
            .is_null()
    );

    // SAFETY: valid string.
    let err: Value = serde_json::from_str(&owned(unsafe {
        ssa_pattern_parse_mini(c("bd [sd").as_ptr())
    }))
    .unwrap();
    assert_eq!(err["ok"], false);
    assert_eq!(err["error"]["line"], 1);
    assert!(err["error"]["message"].as_str().unwrap().len() > 3);

    // SAFETY: valid string.
    let code = owned(unsafe { ssa_pattern_print_code(c(&doc).as_ptr()) });
    assert!(code.contains("bd*4"), "{code}");
}

#[test]
fn query_reports_node_ids() {
    let doc = json!({"schema":1,"root":{"type":"fast","id":"f","factor":2,"child":{"type":"atom","id":"a","value":"bd"}}})
        .to_string();
    // SAFETY: valid strings.
    let haps: Vec<Value> = serde_json::from_str(&owned(unsafe {
        ssa_pattern_query(c(&doc).as_ptr(), c("0").as_ptr(), c("1").as_ptr(), 1)
    }))
    .unwrap();
    assert_eq!(haps[0]["nodeIds"], json!(["a", "f"]));
}

struct Rig {
    e: *mut SsaEngine,
    rendered: Vec<f32>,
    events: Vec<Value>,
}

impl Rig {
    fn new() -> Self {
        let cfg = SsaConfig {
            sample_rate: SR,
            decks: 2,
            max_block: 512,
            stretch_quality: SSA_STRETCH_ECONOMY,
            ..SsaConfig::default()
        };
        // SAFETY: valid config.
        let e = unsafe { ssa_engine_new(&cfg) };
        assert!(!e.is_null());
        // SAFETY: valid engine.
        assert_eq!(unsafe { ssa_pattern_set_auto_tick(e, 0) }, SSA_OK);
        Self {
            e,
            rendered: Vec::new(),
            events: Vec::new(),
        }
    }

    fn cmd(&self, json: &str) -> i32 {
        // SAFETY: valid engine and string.
        unsafe { ssa_engine_command_json(self.e, c(json).as_ptr(), -1) }
    }

    /// One 10 ms step: schedule, then render (keeps the master output).
    fn step(&mut self) {
        // SAFETY: valid engine.
        assert!(unsafe { ssa_pattern_tick(self.e) } >= 0);
        let mut l = vec![0.0f32; 480];
        // SAFETY: buffer of 480 floats, other buses discarded.
        let rc = unsafe {
            ssa_engine_render(
                self.e,
                l.as_mut_ptr(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                480,
            )
        };
        assert_eq!(rc, SSA_OK);
        self.rendered.extend(l);
        let mut buf = vec![0u8; 256 * 1024];
        // SAFETY: valid buffer.
        let n = unsafe { ssa_poll_events(self.e, buf.as_mut_ptr().cast(), buf.len()) };
        assert!(n >= 0);
        for line in std::str::from_utf8(&buf[..usize::try_from(n).unwrap()])
            .unwrap()
            .lines()
        {
            self.events.push(serde_json::from_str(line).unwrap());
        }
    }

    fn frame(&self) -> u64 {
        self.rendered.len() as u64
    }

    /// Frames where a hit starts (impulse sample: first non-zero after silence).
    fn onsets(&self) -> Vec<u64> {
        let r = &self.rendered;
        (0..r.len())
            .filter(|&i| r[i] != 0.0 && (i == 0 || r[i - 1] == 0.0))
            .map(|i| i as u64)
            .collect()
    }
}

impl Drop for Rig {
    fn drop(&mut self) {
        // SAFETY: freed once.
        unsafe { ssa_engine_free(self.e) };
    }
}

#[test]
fn silence_stops_the_pattern_and_cuts_already_scheduled_oneshots() {
    let dir = tempfile::tempdir().unwrap();
    let wav = dir.path().join("sustained.wav");
    write_wav(
        &wav,
        &AudioBuffer::from_mono(SR, vec![0.25; SR as usize * 3]),
        WavFormat::Float32,
    )
    .unwrap();

    let mut rig = Rig::new();
    assert!(rig.cmd(&json!({"type":"loadPadFile","pad":0,"path":wav}).to_string()) > 0);
    let deadline = Instant::now() + Duration::from_secs(10);
    while !rig.events.iter().any(|e| e["type"] == "padLoaded") {
        assert!(Instant::now() < deadline, "pad never loaded");
        rig.step();
        std::thread::sleep(Duration::from_millis(1));
    }

    let ast = serde_json::from_str::<Value>(&s_doc("bd*16")).unwrap();
    assert_eq!(
        rig.cmd(&json!({"type":"patternSchedule","slot":0,"ast":ast,"quantize":"now"}).to_string()),
        SSA_OK,
    );
    for _ in 0..20 {
        rig.step();
    }
    assert!(!rig.onsets().is_empty());
    let cutoff = rig.rendered.len();
    assert_eq!(rig.cmd(r#"{"type":"silence"}"#), SSA_OK);
    // SAFETY: valid engine.
    assert!(unsafe { ssa_pattern_current_cycle(rig.e) } < 0.0);
    for _ in 0..40 {
        rig.step();
    }
    // Allow any samples already buffered by the limiter to reach the output.
    assert!(
        rig.rendered[cutoff + 4_800..]
            .iter()
            .all(|&sample| sample == 0.0)
    );
}

#[test]
fn restarting_a_sequence_starts_its_first_step_after_the_engine_has_been_idle() {
    let dir = tempfile::tempdir().unwrap();
    let wav = dir.path().join("first-step.wav");
    write_wav(
        &wav,
        &AudioBuffer::from_mono(SR, vec![0.25; 512]),
        WavFormat::Float32,
    )
    .unwrap();
    let mut rig = Rig::new();
    assert!(rig.cmd(&json!({"type":"loadPadFile","pad":0,"path":wav}).to_string()) > 0);
    let deadline = Instant::now() + Duration::from_secs(10);
    while !rig.events.iter().any(|e| e["type"] == "padLoaded") {
        assert!(Instant::now() < deadline, "pad never loaded");
        rig.step();
        std::thread::sleep(Duration::from_millis(1));
    }
    while rig.frame() < FRAMES_PER_CYCLE / 3 {
        rig.step();
    }

    let pressed_at = rig.frame();
    let ast: Value = serde_json::from_str(&s_doc("bd")).unwrap();
    assert_eq!(
        rig.cmd(
            &json!({"type":"patternSchedule","slot":1,"ast":ast,"quantize":"now","restart":true})
                .to_string()
        ),
        SSA_OK
    );
    // SAFETY: valid engine.
    assert!(unsafe { ssa_pattern_current_cycle(rig.e) }.abs() < 1e-9);
    for _ in 0..5 {
        rig.step();
    }
    let first = rig
        .events
        .iter()
        .find(|e| e["type"] == "patternEvent")
        .unwrap();
    assert_eq!(first["slot"], 1);
    assert_eq!(first["begin"], 0.0);
    assert_eq!(first["frame"], pressed_at + 960);
    assert!(
        rig.rendered[pressed_at as usize..]
            .iter()
            .any(|v| v.abs() > 0.01)
    );
    // After 50 ms of engine time and 20 ms safety, the playhead is 0.015 cycles in.
    assert!((unsafe { ssa_pattern_current_cycle(rig.e) } - 0.015).abs() < 1e-9);

    let ast: Value = serde_json::from_str(&s_doc("bd*2")).unwrap();
    assert_eq!(
        rig.cmd(
            &json!({"type":"patternSchedule","slot":1,"ast":ast,"quantize":"cycle"}).to_string()
        ),
        SSA_OK
    );
    let origin = pressed_at + 960;
    while rig.frame() < origin + 2 * FRAMES_PER_CYCLE - SR as u64 / 2 {
        rig.step();
    }
    let frames: Vec<_> = rig
        .events
        .iter()
        .filter(|e| e["type"] == "patternEvent")
        .map(|e| e["frame"].as_u64().unwrap())
        .collect();
    assert_eq!(
        frames,
        [
            origin,
            origin + FRAMES_PER_CYCLE,
            origin + 3 * FRAMES_PER_CYCLE / 2
        ]
    );
}

#[test]
fn schedules_pad_hits_on_exact_frames_swaps_on_cycle_and_stops() {
    let dir = tempfile::tempdir().unwrap();
    let wav = dir.path().join("impulse.wav");
    let mut impulse = vec![0.0f32; 1_000];
    impulse[0] = 1.0;
    write_wav(
        &wav,
        &AudioBuffer::from_mono(SR, impulse),
        WavFormat::Float32,
    )
    .unwrap();

    let mut rig = Rig::new();
    // "bd" → pad 0 of bank 0 through the default sound map.
    assert!(rig.cmd(&json!({"type":"loadPadFile","pad":0,"path":wav}).to_string()) > 0);
    let deadline = Instant::now() + Duration::from_secs(10);
    while !rig.events.iter().any(|e| e["type"] == "padLoaded") {
        assert!(Instant::now() < deadline, "pad never loaded");
        rig.step();
        std::thread::sleep(Duration::from_millis(1));
    }
    assert!(rig.onsets().is_empty());
    assert_eq!(
        rig.cmd(r#"{"type":"patternSetCps","cps":0.5}"#),
        SSA_OK,
        "{}",
        last_error()
    );

    let schedule_at = rig.frame();
    let doc = s_doc("bd*4");
    assert_eq!(
        rig.cmd(&format!(
            r#"{{"type":"patternSchedule","slot":0,"ast":{doc},"quantize":"now"}}"#
        )),
        SSA_OK,
        "{}",
        last_error()
    );
    // Play until just past cycle 2, then queue "bd*2" for the next cycle (3).
    while rig.frame() < 2 * FRAMES_PER_CYCLE + 4_800 {
        rig.step();
    }
    // SAFETY: valid engine.
    let cycle = unsafe { ssa_pattern_current_cycle(rig.e) };
    assert!((cycle - 2.05).abs() < 0.01, "{cycle}");
    let doc2 = s_doc("bd*2");
    // SAFETY: valid engine and string.
    assert_eq!(
        unsafe { ssa_pattern_schedule(rig.e, 0, c(&doc2).as_ptr(), SSA_QUANTIZE_CYCLE) },
        SSA_OK
    );
    while rig.frame() < 5 * FRAMES_PER_CYCLE {
        rig.step();
    }
    let stop_at = rig.frame();
    assert_eq!(rig.cmd(r#"{"type":"patternStop","slot":0}"#), SSA_OK);
    // SAFETY: valid engine.
    assert!(unsafe { ssa_pattern_current_cycle(rig.e) } < 0.0);
    while rig.frame() < 6 * FRAMES_PER_CYCLE {
        rig.step();
    }

    let onsets = rig.onsets();
    let quarter = FRAMES_PER_CYCLE / 4;
    let first = schedule_at.div_ceil(quarter) * quarter;
    let mut expected: Vec<u64> = (first..3 * FRAMES_PER_CYCLE)
        .step_by(usize::try_from(quarter).unwrap())
        .collect();
    expected.extend(
        (3 * FRAMES_PER_CYCLE..stop_at + 10_000)
            .step_by(usize::try_from(FRAMES_PER_CYCLE / 2).unwrap()),
    );
    // Hits already handed to the engine (lookahead) still play after `stop`; nothing later.
    let lookahead_end = stop_at + 10_000;
    let expected: Vec<u64> = expected
        .into_iter()
        .filter(|f| *f < lookahead_end && *f < 6 * FRAMES_PER_CYCLE)
        .collect();
    let onsets: Vec<u64> = onsets.into_iter().filter(|f| *f < lookahead_end).collect();
    // The first hit may fall inside the safety margin after scheduling and be skipped.
    let onsets_from =
        |v: &[u64], from: u64| v.iter().copied().filter(|f| *f >= from).collect::<Vec<_>>();
    let from = schedule_at + 4_800;
    let got = onsets_from(&onsets, from);
    // 2.x cycles of quarters, then two cycles of halves (+ lookahead tail).
    assert!(got.len() >= 10, "{got:?}");
    assert_eq!(got, onsets_from(&expected, from));
    assert!(
        rig.onsets().iter().all(|f| *f < lookahead_end),
        "hits after stop"
    );

    let highlights: Vec<&Value> = rig
        .events
        .iter()
        .filter(|e| e["type"] == "patternEvent")
        .collect();
    assert!(highlights.len() >= 10);
    assert_eq!(highlights[0]["slot"], 0);
    assert_eq!(highlights[0]["value"]["s"], "bd");
    assert!(
        highlights[0]["locations"]
            .as_array()
            .is_some_and(|l| !l.is_empty())
    );
}

#[test]
fn unsupported_outputs_and_unknown_sounds_are_reported_once() {
    let mut rig = Rig::new();
    let inner = mini_doc("bd")["root"].clone();
    let doc = json!({"schema":1,"root":{"type":"output","target":{"kind":"inst","id":"piano"},
        "child":{"type":"control","name":"s","value":inner}}});
    assert_eq!(
        rig.cmd(&json!({"type":"patternSchedule","slot":1,"ast":doc,"quantize":"now"}).to_string()),
        SSA_OK,
        "{}",
        last_error()
    );
    assert_eq!(rig.cmd(&json!({"type":"patternSchedule","slot":2,"ast":serde_json::from_str::<Value>(&s_doc("zzz")).unwrap(),"quantize":"now"}).to_string()), SSA_OK);
    for _ in 0..500 {
        rig.step();
    }
    let count = |t: &str| rig.events.iter().filter(|e| e["type"] == t).count();
    assert_eq!(count("unsupportedOutput"), 1);
    assert_eq!(count("unknownSound"), 1);
    assert!(rig.onsets().is_empty());
    assert_eq!(rig.cmd(r#"{"type":"patternStopAll"}"#), SSA_OK);
}

#[test]
fn sound_map_and_bpm_validation() {
    let rig = Rig::new();
    // SAFETY: valid engine and strings.
    unsafe {
        assert_eq!(
            ssa_pattern_set_sound_map(rig.e, 1, c(r#"{"kick":3,"sd:2":7}"#).as_ptr()),
            SSA_OK
        );
        assert_eq!(
            ssa_pattern_set_sound_map(rig.e, 1, c(r#"{"kick":16}"#).as_ptr()),
            SSA_ERR_INVALID_ARGUMENT
        );
        assert_eq!(
            ssa_pattern_set_sound_map(rig.e, 1, c("[1]").as_ptr()),
            SSA_ERR_INVALID_JSON
        );
        assert_eq!(ssa_pattern_set_cps(rig.e, 0.0), SSA_ERR_INVALID_ARGUMENT);
        assert_eq!(
            ssa_pattern_schedule(rig.e, 0, c("{}").as_ptr(), SSA_QUANTIZE_NOW),
            SSA_ERR_INVALID_JSON
        );
        assert_eq!(
            ssa_pattern_schedule(rig.e, 0, c(&s_doc("bd")).as_ptr(), 9),
            SSA_ERR_INVALID_ARGUMENT
        );
    }
    assert_eq!(rig.cmd(r#"{"type":"setBpm","bpm":120}"#), SSA_OK);
    assert_eq!(
        rig.cmd(r#"{"type":"patternSetSoundMap","bank":2,"map":{"bd":1}}"#),
        SSA_OK
    );
}
