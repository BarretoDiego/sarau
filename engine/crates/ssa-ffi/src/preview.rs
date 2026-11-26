//! Library preview (`docs/instrument-zones.md` §2, "Prévia da biblioteca"): one file at a
//! time on reserved pads after the instruments, heard on master and headphones, never
//! touching the user's pads or the decks.

use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Weak};
use std::thread;
use std::time::Duration;

use serde_json::json;
use ssa_core::{Command, PadBus, PadMode, PadParams};

use crate::engine::{Shared, lock};
use crate::error::{FfiError, FfiResult};
use crate::instruments::{PREVIEW_PAD, PREVIEW_PADS};
use crate::zones::decode_limited;

/// Default and largest preview length.
pub(crate) const DEFAULT_PREVIEW_SECS: f64 = 12.0;
pub(crate) const MAX_PREVIEW_SECS: f64 = 60.0;
/// How often the end of a preview is checked.
const WATCH_INTERVAL: Duration = Duration::from_millis(15);

/// The preview that is sounding.
#[derive(Debug, Clone, Copy)]
struct Playing {
    job: i32,
    pad: usize,
}

#[derive(Debug, Default)]
pub(crate) struct PreviewState {
    /// Requested, still decoding.
    pending: Option<i32>,
    current: Option<Playing>,
    /// Slot (`0..PREVIEW_PADS`) the next preview uses.
    next_slot: usize,
}

fn preview_params() -> PadParams {
    PadParams {
        gain: 1.0,
        mode: PadMode::Gate,
        mono: true,
        attack_ms: 3.0,
        release_ms: 40.0,
        bus: PadBus::Preview,
        ..PadParams::default()
    }
}

impl Shared {
    fn preview_ended(&self, job: i32, reason: &str, message: Option<&str>) {
        let mut event = json!({"type": "previewEnded", "job": job, "reason": reason});
        if let Some(m) = message {
            event["message"] = json!(m);
        }
        self.push_event(&event);
    }

    /// Fades the sounding preview out and reports it stopped.
    #[expect(
        clippy::result_large_err,
        reason = "the rejected command is handed back for retry, control thread only"
    )]
    fn stop_current_preview(&self, state: &mut PreviewState) {
        if let Some(p) = state.current.take() {
            let pad = p.pad;
            // A full queue leaves the old preview to run out by itself; it is still replaced.
            let _ = self.send_retrying(|h| h.send(Command::PadOff { pad }));
            self.preview_ended(p.job, "stopped", None);
        }
    }

    /// `previewPlay`: decodes on a worker and cuts the previous preview when ready.
    pub(crate) fn preview_play(
        this: &Arc<Self>,
        path: String,
        start_secs: f64,
        max_secs: f64,
    ) -> FfiResult<i32> {
        let job = this.next_job();
        let generation = {
            let mut state = lock(&this.preview);
            let generation = this.preview_generation.fetch_add(1, Ordering::AcqRel) + 1;
            if let Some(old) = state.pending.replace(job) {
                this.preview_ended(old, "stopped", None);
            }
            generation
        };
        let shared = Arc::clone(this);
        let spawned = thread::Builder::new()
            .name("ssa-preview".into())
            .spawn(move || {
                let s = Arc::clone(&shared);
                let run = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
                    Self::run_preview(s, job, generation, &path, start_secs, max_secs);
                }));
                if run.is_err() {
                    shared.preview_ended(job, "error", Some("panic while previewing"));
                }
            });
        if let Err(e) = spawned {
            let mut state = lock(&this.preview);
            if state.pending == Some(job) {
                state.pending = None;
            }
            return Err(FfiError::new(
                crate::error::SSA_ERR_MEDIA,
                format!("cannot spawn preview: {e}"),
            ));
        }
        Ok(job)
    }

    /// `previewStop`.
    pub(crate) fn preview_stop(&self) {
        let mut state = lock(&self.preview);
        self.preview_generation.fetch_add(1, Ordering::AcqRel);
        if let Some(job) = state.pending.take() {
            self.preview_ended(job, "stopped", None);
        }
        self.stop_current_preview(&mut state);
    }

    #[expect(
        clippy::result_large_err,
        reason = "the rejected command is handed back for retry, control thread only"
    )]
    fn run_preview(
        this: Arc<Self>,
        job: i32,
        generation: u64,
        path: &str,
        start_secs: f64,
        max_secs: f64,
    ) {
        let decoded = decode_limited(Path::new(path), start_secs, max_secs, 0);
        let mut state = lock(&this.preview);
        if this.preview_generation.load(Ordering::Acquire) != generation {
            return;
        }
        state.pending = None;
        this.stop_current_preview(&mut state);
        let audio = match decoded {
            Ok(b) if b.frames() > 0 => Arc::new(b),
            Ok(_) => {
                return this.preview_ended(job, "error", Some("nothing to play in this range"));
            }
            Err(e) => return this.preview_ended(job, "error", Some(&e.to_string())),
        };
        let pad = PREVIEW_PAD + state.next_slot;
        state.next_slot = (state.next_slot + 1) % PREVIEW_PADS;
        let (end, sample_rate) = (audio.frames(), audio.sample_rate);
        let duration_secs = audio.duration_secs();
        let start_frame = lock(&this.handle).snapshot().frame;
        let sent = this.send_retrying(|h| {
            h.send(Command::LoadPad {
                pad,
                audio,
                start: 0,
                end,
            })
        }) && this.send_retrying(|h| {
            h.send(Command::SetPadParams {
                pad,
                params: preview_params(),
            })
        }) && this.send_retrying(|h| h.send(Command::PadOn { pad, velocity: 1.0 }));
        if !sent {
            return this.preview_ended(
                job,
                "error",
                Some("command queue full (is the output running?)"),
            );
        }
        state.current = Some(Playing { job, pad });
        this.push_event(&json!({
            "type": "previewStarted", "job": job, "durationSecs": duration_secs, "sampleRate": sample_rate,
        }));
        #[expect(
            clippy::cast_possible_truncation,
            clippy::cast_sign_loss,
            reason = "at most a minute of frames"
        )]
        let expected = (duration_secs * f64::from(this.sample_rate)) as u64;
        let grace = u64::from(this.sample_rate / 4);
        drop(state);
        let weak = Arc::downgrade(&this);
        drop(this);
        Self::watch_preview(&weak, job, start_frame, expected + grace);
    }

    /// Reports the natural end: the preview voice was heard and is gone, or the engine
    /// clock passed the preview length without ever seeing it (very short files).
    fn watch_preview(weak: &Weak<Self>, job: i32, start_frame: u64, deadline_frames: u64) {
        let mut seen = false;
        loop {
            thread::sleep(WATCH_INTERVAL);
            let Some(shared) = weak.upgrade() else { return };
            let mut state = lock(&shared.preview);
            if state.current.map(|p| p.job) != Some(job) {
                return;
            }
            let snap = lock(&shared.handle).snapshot();
            if snap.preview_voices > 0 {
                seen = true;
                continue;
            }
            if seen || snap.frame.saturating_sub(start_frame) > deadline_frames {
                state.current = None;
                drop(state);
                shared.preview_ended(job, "end", None);
                return;
            }
        }
    }
}
