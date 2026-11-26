//! Live-coding glue: `ssa-pattern` documents → engine commands, scheduled by frame.
//!
//! Stateless helpers (validate, query, mini-notation, printer) plus a per-engine
//! pattern player: one [`Scheduler`] per slot, using a shared clock or a local origin.
//! Slots advance window by window (lookahead [`LOOKAHEAD_SECS`]) against the engine frame clock. Events
//! become `PadOn`/`PadOff` with `send_at(frame)`. Runs on a control thread (`ssa-pattern`,
//! ~10 ms period) or, when auto-tick is off, on explicit [`PatternPlayer::tick`] calls.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Weak};
use std::thread;
use std::time::Duration;

use serde_json::{Value, json};
use ssa_core::Command;
use ssa_pattern::{
    Fraction, Hap, Pattern, Quantize, ScheduledEvent, Scheduler, Span, from_json, to_json,
};

use crate::engine::{Shared, lock};
use crate::error::{FfiError, FfiResult, SSA_ERR_INVALID_ARGUMENT, SSA_ERR_INVALID_JSON};

/// How far ahead events are handed to the engine.
pub(crate) const LOOKAHEAD_SECS: f64 = 0.15;
/// Gap between the engine clock and the first scheduled frame (covers one tick of jitter).
pub(crate) const SAFETY_SECS: f64 = 0.02;
/// Period of the scheduler thread.
const TICK: Duration = Duration::from_millis(10);
/// Cycles per bar for `quantize = bar`.
pub(crate) const CYCLES_PER_BAR: u32 = 4;
/// Most `patternEvent` highlight events queued per tick.
const MAX_HIGHLIGHTS_PER_TICK: usize = 64;
/// Pads per bank.
const PADS_PER_BANK: usize = 16;

/// `ssa_pattern_schedule` quantize: replace at once.
pub const SSA_QUANTIZE_NOW: u32 = 0;
/// `ssa_pattern_schedule` quantize: at the next cycle.
pub const SSA_QUANTIZE_CYCLE: u32 = 1;
/// `ssa_pattern_schedule` quantize: at the next bar (4 cycles).
pub const SSA_QUANTIZE_BAR: u32 = 2;

pub(crate) fn quantize_arg(q: u32) -> FfiResult<Quantize> {
    match q {
        SSA_QUANTIZE_NOW => Ok(Quantize::Immediate),
        SSA_QUANTIZE_CYCLE => Ok(Quantize::Cycle),
        SSA_QUANTIZE_BAR => Ok(Quantize::Bar(CYCLES_PER_BAR)),
        _ => Err(FfiError::invalid(format!("unknown quantize {q}"))),
    }
}

/// Default sound → pad map of every bank (General-MIDI-ish drum names).
fn default_sound_map() -> HashMap<String, usize> {
    let pairs: [(&str, usize); 31] = [
        ("bd", 0),
        ("kick", 0),
        ("sd", 1),
        ("sn", 1),
        ("snare", 1),
        ("hh", 2),
        ("ch", 2),
        ("oh", 3),
        ("cp", 4),
        ("clap", 4),
        ("rim", 5),
        ("rs", 5),
        ("lt", 6),
        ("tom", 6),
        ("ht", 7),
        ("mt", 8),
        ("cr", 9),
        ("crash", 9),
        ("rd", 10),
        ("ride", 10),
        ("cb", 11),
        ("cowbell", 11),
        ("perc", 12),
        ("sh", 13),
        ("shaker", 13),
        ("tb", 14),
        ("tamb", 14),
        ("fx", 15),
        ("misc", 15),
        ("hc", 2),
        ("ho", 3),
    ];
    pairs.into_iter().map(|(k, v)| (k.to_owned(), v)).collect()
}

// ----- stateless helpers ----------------------------------------------------------------

/// Parses a pattern document (`{"schema":1,"root":…}`), mapping errors to `SSA_ERR_INVALID_JSON`.
pub(crate) fn parse_doc(json: &str) -> FfiResult<Pattern> {
    from_json(json).map_err(|e| FfiError::new(SSA_ERR_INVALID_JSON, e.to_string()))
}

/// Parses `"n"`, `"n/d"` or a decimal into an exact fraction.
pub(crate) fn parse_fraction(s: &str) -> FfiResult<Fraction> {
    let s = s.trim();
    let bad = || FfiError::invalid(format!("not a fraction: {s:?}"));
    if let Some((n, d)) = s.split_once('/') {
        let n: i64 = n.trim().parse().map_err(|_| bad())?;
        let d: i64 = d.trim().parse().map_err(|_| bad())?;
        return Fraction::checked_new(n, d).ok_or_else(bad);
    }
    if let Ok(n) = s.parse::<i64>() {
        return Ok(Fraction::from_int(n));
    }
    s.parse::<f64>()
        .ok()
        .and_then(Fraction::from_f64)
        .ok_or_else(bad)
}

fn span_json(s: &Span) -> Value {
    json!({"start": s.start, "end": s.end})
}

fn hap_json(h: &Hap) -> Value {
    let ts =
        |t: ssa_pattern::TimeSpan| json!({"begin": t.begin.to_string(), "end": t.end.to_string()});
    json!({
        "whole": h.whole.map(ts),
        "part": ts(h.part),
        "value": h.value,
        "locations": h.locations.iter().map(span_json).collect::<Vec<_>>(),
        "nodeIds": h.node_ids,
    })
}

/// Haps of `doc` in `[begin, end)` as a JSON array (onsets only, sorted, or all fragments).
pub(crate) fn query_json(
    doc: &str,
    begin: &str,
    end: &str,
    onsets_only: bool,
) -> FfiResult<String> {
    let p = parse_doc(doc)?;
    let (b, e) = (parse_fraction(begin)?, parse_fraction(end)?);
    if e < b {
        return Err(FfiError::invalid("end < begin"));
    }
    let haps = if onsets_only {
        ssa_pattern::onsets(&p, b, e)
    } else {
        ssa_pattern::query(&p, b, e)
    };
    Ok(Value::Array(haps.iter().map(hap_json).collect()).to_string())
}

/// `{"ok":true,"ast":<document>}` or `{"ok":false,"error":{message,span,line,col}}`.
pub(crate) fn parse_mini_json(src: &str) -> FfiResult<String> {
    Ok(match ssa_pattern::parse_mini(src) {
        Ok(p) => {
            let doc = to_json(&p).map_err(|e| FfiError::new(SSA_ERR_INVALID_JSON, e.to_string()))?;
            let ast: Value = serde_json::from_str(&doc).map_err(|e| FfiError::new(SSA_ERR_INVALID_JSON, e.to_string()))?;
            json!({"ok": true, "ast": ast}).to_string()
        }
        Err(e) => json!({
            "ok": false,
            "error": {"message": e.message, "span": span_json(&e.span), "line": e.line, "col": e.col},
        })
        .to_string(),
    })
}

pub(crate) fn print_code_json(doc: &str) -> FfiResult<String> {
    Ok(ssa_pattern::print_code(&parse_doc(doc)?))
}

// ----- player ---------------------------------------------------------------------------

#[derive(Debug)]
enum SlotClock {
    Shared,
    WaitingForFirstWindow,
    Local,
}

#[derive(Debug)]
struct PatternSlot {
    scheduler: Scheduler,
    clock: SlotClock,
}

/// Per-engine pattern playback state (lives in [`Shared`], guarded by a mutex).
#[derive(Debug)]
pub(crate) struct PatternState {
    /// Pattern-less scheduler that carries the shared cycle clock; slots are cloned from it.
    clock: Scheduler,
    slots: BTreeMap<u32, PatternSlot>,
    /// End of the last scheduled window (frame); `None` until the first tick with a slot.
    cursor: Option<u64>,
    sound_maps: HashMap<u32, HashMap<String, usize>>,
    /// `(slot, what)` already reported as unsupported/unknown (reported once).
    reported: HashSet<(u32, String)>,
}

impl PatternState {
    pub(crate) fn new(sample_rate: u32) -> Self {
        Self {
            clock: Scheduler::new(0.5, sample_rate, 0),
            slots: BTreeMap::new(),
            cursor: None,
            sound_maps: HashMap::new(),
            reported: HashSet::new(),
        }
    }
}

/// Pattern player API on top of the shared engine state.
pub(crate) struct PatternPlayer;

impl PatternPlayer {
    pub(crate) fn schedule(
        shared: &Arc<Shared>,
        slot: u32,
        pattern: Pattern,
        quantize: Quantize,
        restart: bool,
    ) {
        {
            let mut st = lock(&shared.pattern);
            let clock = st.clock.clone();
            let slot_state = st.slots.entry(slot).or_insert_with(|| PatternSlot {
                scheduler: clock,
                clock: if restart {
                    SlotClock::WaitingForFirstWindow
                } else {
                    SlotClock::Shared
                },
            });
            slot_state.scheduler.set_pattern(pattern, quantize);
            st.reported.retain(|(s, _)| *s != slot);
        }
        Self::ensure_thread(shared);
    }

    pub(crate) fn stop(shared: &Shared, slot: u32) {
        let mut st = lock(&shared.pattern);
        st.slots.remove(&slot);
        if st.slots.is_empty() {
            st.cursor = None;
        }
    }

    pub(crate) fn stop_all(shared: &Shared) {
        let mut st = lock(&shared.pattern);
        st.slots.clear();
        st.cursor = None;
    }

    pub(crate) fn silence(shared: &Shared) {
        // `tick` locks pattern state before producing audio commands. Holding that
        // lock through the barrier keeps a previous pattern from queueing new notes.
        let mut st = lock(&shared.pattern);
        st.slots.clear();
        st.cursor = None;
        st.reported.clear();
        lock(&shared.handle).silence();
    }

    pub(crate) fn set_cps(shared: &Shared, cps: f64) -> FfiResult<()> {
        if !(cps.is_finite() && cps > 0.0) {
            return Err(FfiError::invalid("cps must be > 0"));
        }
        let mut st = lock(&shared.pattern);
        st.clock.set_cps(cps);
        for slot in st.slots.values_mut() {
            slot.scheduler.set_cps(cps);
        }
        Ok(())
    }

    pub(crate) fn set_sound_map(
        shared: &Shared,
        bank: u32,
        map: HashMap<String, usize>,
    ) -> FfiResult<()> {
        if let Some((name, _)) = map.iter().find(|(_, p)| **p >= PADS_PER_BANK) {
            return Err(FfiError::new(
                SSA_ERR_INVALID_ARGUMENT,
                format!("pad index of {name:?} must be 0..16"),
            ));
        }
        lock(&shared.pattern).sound_maps.insert(bank, map);
        Ok(())
    }

    /// Cycle at the engine's current frame, `None` when no slot plays. A single
    /// restarted slot supplies its local cycle to the sequencer playhead.
    pub(crate) fn current_cycle(shared: &Shared, frame: u64) -> Option<f64> {
        let st = lock(&shared.pattern);
        if st.slots.is_empty() {
            return None;
        }
        if st.slots.len() == 1
            && let Some(slot) = st.slots.values().next()
        {
            match slot.clock {
                SlotClock::Shared => {}
                SlotClock::WaitingForFirstWindow => return Some(0.0),
                SlotClock::Local => {
                    return Some(slot.scheduler.cycle_at_frame(frame).to_f64().max(0.0));
                }
            }
        }
        Some(st.clock.cycle_at_frame(frame).to_f64())
    }

    fn ensure_thread(shared: &Arc<Shared>) {
        if !shared.pattern_auto_tick.load(Ordering::Acquire)
            || shared.pattern_thread.swap(true, Ordering::AcqRel)
        {
            return;
        }
        let weak: Weak<Shared> = Arc::downgrade(shared);
        let spawned = thread::Builder::new()
            .name("ssa-pattern".into())
            .spawn(move || {
                loop {
                    thread::sleep(TICK);
                    let Some(shared) = weak.upgrade() else { break };
                    if !shared.pattern_auto_tick.load(Ordering::Acquire) {
                        shared.pattern_thread.store(false, Ordering::Release);
                        break;
                    }
                    // A panic must not kill the thread silently: drop the tick and go on.
                    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        Self::tick(&shared)
                    }));
                }
            });
        if spawned.is_err() {
            shared.pattern_thread.store(false, Ordering::Release);
        }
    }

    /// One scheduling pass: hands the engine every event up to `now + lookahead`.
    /// Returns how many pad commands were queued.
    pub(crate) fn tick(shared: &Shared) -> usize {
        let now = lock(&shared.handle).snapshot().frame;
        let sr = f64::from(shared.sample_rate);
        #[expect(
            clippy::cast_possible_truncation,
            clippy::cast_sign_loss,
            reason = "small positive frame counts"
        )]
        let (lookahead, margin) = ((LOOKAHEAD_SECS * sr) as u64, (SAFETY_SECS * sr) as u64);

        let mut st = lock(&shared.pattern);
        if st.slots.is_empty() {
            return 0;
        }
        let start = match st.cursor {
            // Engine overtook the scheduled window (stall): skip ahead (a seek).
            Some(c) if c >= now + margin / 2 => c,
            _ => now + margin,
        };
        let end = now + margin + lookahead;
        if end <= start {
            return 0;
        }
        let _ = st.clock.events_between(start, end);
        let mut events: Vec<(u32, ScheduledEvent)> = Vec::new();
        for (slot, slot_state) in &mut st.slots {
            if matches!(slot_state.clock, SlotClock::WaitingForFirstWindow) {
                // The first tick can arrive late. Anchor at the actual safe start
                // so the very first step is in the window even after a stall.
                slot_state.scheduler.start_clock_at(start);
                slot_state.clock = SlotClock::Local;
            }
            events.extend(
                slot_state
                    .scheduler
                    .events_between(start, end)
                    .into_iter()
                    .map(|e| (*slot, e)),
            );
        }
        st.cursor = Some(end);
        events.sort_by_key(|(_, e)| e.frame);

        let mut sent = 0;
        let mut highlights = 0;
        for (slot, ev) in events {
            match resolve(&mut st, &ev) {
                Target::Pad { pad, velocity } if pad < shared.limits.pads => {
                    let on =
                        shared.send_all(vec![Command::PadOn { pad, velocity }], Some(ev.frame));
                    let off_at = ev.frame + ev.duration_frames.max(1);
                    let off = shared.send_all(vec![Command::PadOff { pad }], Some(off_at));
                    if on.is_ok() {
                        sent += 1;
                    }
                    if on.is_err() || off.is_err() {
                        report_once(
                            shared,
                            &mut st,
                            slot,
                            "queueFull",
                            json!({"type":"patternQueueFull","slot":slot}),
                        );
                    }
                }
                Target::Pad { pad, .. } => {
                    report_once(
                        shared,
                        &mut st,
                        slot,
                        &format!("pad:{pad}"),
                        json!({"type":"unknownSound","slot":slot,"pad":pad,"message":"pad out of range"}),
                    );
                }
                Target::Unsupported(kind) => {
                    report_once(
                        shared,
                        &mut st,
                        slot,
                        &format!("out:{kind}"),
                        json!({"type":"unsupportedOutput","slot":slot,"out":kind}),
                    );
                }
                Target::Unknown(name) => {
                    report_once(
                        shared,
                        &mut st,
                        slot,
                        &format!("sound:{name}"),
                        json!({"type":"unknownSound","slot":slot,"sound":name}),
                    );
                }
            }
            if highlights < MAX_HIGHLIGHTS_PER_TICK {
                highlights += 1;
                shared.push_event(&json!({
                    "type": "patternEvent",
                    "slot": slot,
                    "frame": ev.frame,
                    "begin": ev.cycle.to_f64(),
                    "end": ev.cycle.to_f64() + ev.duration_frames as f64 * st.clock.cps() / sr,
                    "value": ev.value,
                    "locations": ev.locations.iter().map(span_json).collect::<Vec<_>>(),
                    "nodeIds": ev.node_ids,
                }));
            }
        }
        sent
    }
}

fn report_once(shared: &Shared, st: &mut PatternState, slot: u32, key: &str, event: Value) {
    if st.reported.insert((slot, key.to_owned())) {
        shared.push_event(&event);
    }
}

enum Target {
    Pad { pad: usize, velocity: f32 },
    Unsupported(String),
    Unknown(String),
}

/// Maps an event's payload to a pad: output bank (`out`/`outId`, default pads bank 0) and
/// the sound name through that bank's map (`s:n` first, then `s`; bare numbers are pad indices).
fn resolve(st: &mut PatternState, ev: &ScheduledEvent) -> Target {
    let v = &ev.value;
    let out = v.get("out").and_then(|s| s.as_str()).unwrap_or("pads");
    if out != "pads" {
        return Target::Unsupported(out.to_owned());
    }
    #[expect(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        reason = "bank index"
    )]
    let bank = v
        .get("outId")
        .and_then(ssa_pattern::Scalar::as_f64)
        .map_or(0, |b| b.max(0.0) as u32);
    let velocity = {
        let gain = v
            .get("gain")
            .and_then(ssa_pattern::Scalar::as_f64)
            .unwrap_or(1.0);
        let vel = v
            .get("velocity")
            .and_then(ssa_pattern::Scalar::as_f64)
            .unwrap_or(1.0);
        #[expect(clippy::cast_possible_truncation, reason = "0..1")]
        let x = (gain * vel).clamp(0.0, 1.0) as f32;
        x
    };
    let base = bank as usize * PADS_PER_BANK;
    let sound = v
        .get("s")
        .or_else(|| v.get("value"))
        .or_else(|| v.get("note"));
    let Some(sound) = sound else {
        return Target::Unknown(String::new());
    };
    if let Some(name) = sound.as_str().filter(|s| s.parse::<f64>().is_err()) {
        let n = v.get("n").and_then(ssa_pattern::Scalar::as_f64);
        let map = st.sound_maps.entry(bank).or_insert_with(default_sound_map);
        let with_n = n.map(|n| format!("{name}:{n}"));
        let idx = with_n
            .as_deref()
            .and_then(|k| map.get(k))
            .or_else(|| map.get(name))
            .copied();
        return match idx {
            Some(i) => Target::Pad {
                pad: base + i,
                velocity,
            },
            None => Target::Unknown(name.to_owned()),
        };
    }
    match sound.as_f64() {
        #[expect(
            clippy::cast_possible_truncation,
            clippy::cast_sign_loss,
            reason = "pad index"
        )]
        Some(x) if x >= 0.0 => Target::Pad {
            pad: base + (x as usize) % PADS_PER_BANK,
            velocity,
        },
        _ => Target::Unknown(sound.to_string()),
    }
}
