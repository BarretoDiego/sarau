//! Master recording (`docs/creative/dj.md`, set recording): the engine taps the post-limiter
//! master into a lock-free ring, a writer thread drains it into a 24-bit WAV at the engine
//! rate. The tap lives inside the realtime engine, so it follows the engine across output
//! restarts (route changes) and the file stays one contiguous take.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU8, Ordering};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde_json::json;
use ssa_core::{Command, RecordReader, record_tap};
use ssa_media::{MediaError, WavStreamWriter};

use crate::engine::{Shared, lock};
use crate::error::{FfiError, FfiResult, SSA_ERR_BUSY, SSA_ERR_MEDIA, SSA_ERR_QUEUE_FULL};

/// Ring capacity in seconds of audio (the writer drains every few ms).
const RING_SECS: u32 = 4;
/// Writer poll interval when the ring is empty.
const POLL: Duration = Duration::from_millis(10);
/// How often the WAV header is patched, so a crash loses at most this much.
const SYNC_EVERY: Duration = Duration::from_secs(1);
/// How long a stop waits for the engine to drop the tap (it does so on its next block).
const STOP_GRACE: Duration = Duration::from_millis(300);

const RUN: u8 = 0;
/// `recordStop`: finish once the engine closed the tap (or after [`STOP_GRACE`]).
const STOP: u8 = 1;
/// Engine teardown: no more blocks will render, finish with what is queued.
const STOP_NOW: u8 = 2;
/// Like [`STOP`], asked by the native module because the app went to the background.
const STOP_BACKGROUND: u8 = 3;

/// Why `recordStop` was sent, echoed as `reason` in `recordStopped`.
#[derive(Debug, Clone, Copy, serde::Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) enum StopReason {
    /// The app asked (a button, the end of a take).
    #[default]
    User,
    /// The app left the foreground: the module finalises the file instead of recording
    /// silence with no one to stop it.
    Background,
}

/// Recording file format as written in JSON.
#[derive(Debug, Clone, Copy, serde::Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RecordFormat {
    /// 24-bit PCM WAV (`"wav"` is accepted as the same thing).
    #[default]
    #[serde(alias = "wav")]
    Wav24,
    /// Not available (no permissive FLAC encoder in the engine yet): rejected.
    Flac,
}

pub(crate) struct ActiveRecording {
    job: i32,
    path: PathBuf,
    stop: Arc<AtomicU8>,
    thread: Option<JoinHandle<()>>,
}

#[derive(Default)]
pub(crate) struct RecordingState {
    active: Option<ActiveRecording>,
    /// Writers told to stop that may still be finishing their file.
    finishing: Vec<JoinHandle<()>>,
}

struct Writer {
    job: i32,
    path: PathBuf,
    reader: RecordReader,
    wav: WavStreamWriter,
    stop: Arc<AtomicU8>,
}

/// How the writer loop ended.
enum End {
    Stopped,
    Limit,
    Failed(MediaError),
}

impl Shared {
    /// `recordStart`. Returns a job id; `recordStarted` is queued before returning.
    pub(crate) fn record_start(
        this: &Arc<Self>,
        path: String,
        format: RecordFormat,
    ) -> FfiResult<i32> {
        if format == RecordFormat::Flac {
            return Err(FfiError::invalid(
                "flac recording is not supported yet; use \"wav24\"",
            ));
        }
        if path.is_empty() {
            return Err(FfiError::invalid("recordStart needs a path"));
        }
        let mut state = lock(&this.recording);
        if let Some(active) = &state.active {
            return Err(FfiError::new(
                SSA_ERR_BUSY,
                format!("already recording to {}", active.path.display()),
            ));
        }
        state.finishing.retain(|h| !h.is_finished());
        let path = PathBuf::from(path);
        if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
            std::fs::create_dir_all(dir).map_err(|e| {
                FfiError::new(
                    SSA_ERR_MEDIA,
                    format!("cannot create {}: {e}", dir.display()),
                )
            })?;
        }
        let wav = WavStreamWriter::create(&path, this.sample_rate)
            .map_err(|e| FfiError::new(SSA_ERR_MEDIA, format!("cannot create recording: {e}")))?;
        let capacity = usize::try_from(this.sample_rate * RING_SECS).unwrap_or(1 << 20);
        let (tap, reader) = record_tap(capacity);
        if lock(&this.handle)
            .send(Command::StartRecording(tap))
            .is_err()
        {
            drop(wav);
            let _ = std::fs::remove_file(&path);
            return Err(FfiError::new(SSA_ERR_QUEUE_FULL, "command queue full"));
        }
        let job = this.next_job();
        let stop = Arc::new(AtomicU8::new(RUN));
        let writer = Writer {
            job,
            path: path.clone(),
            reader,
            wav,
            stop: Arc::clone(&stop),
        };
        let shared = Arc::clone(this);
        let spawned = thread::Builder::new()
            .name("ssa-record".into())
            .spawn(move || shared.run_writer(writer));
        let thread = match spawned {
            Ok(t) => t,
            Err(e) => {
                let _ = lock(&this.handle).send(Command::StopRecording);
                return Err(FfiError::new(
                    SSA_ERR_MEDIA,
                    format!("cannot start the recorder: {e}"),
                ));
            }
        };
        state.active = Some(ActiveRecording {
            job,
            path: path.clone(),
            stop,
            thread: Some(thread),
        });
        drop(state);
        this.push_event(&json!({
            "type": "recordStarted", "job": job, "path": path.display().to_string(),
            "sampleRate": this.sample_rate, "format": "wav24",
        }));
        Ok(job)
    }

    /// `recordStop`: the writer finalises the file and sends `recordStopped`.
    pub(crate) fn record_stop(&self, reason: StopReason) -> FfiResult<i32> {
        let mut state = lock(&self.recording);
        let Some(mut active) = state.active.take() else {
            return Err(FfiError::invalid("no recording in progress"));
        };
        let flag = match reason {
            StopReason::User => STOP,
            StopReason::Background => STOP_BACKGROUND,
        };
        active.stop.store(flag, Ordering::Release);
        // A full queue is fine: the writer stops after STOP_GRACE and the engine drops
        // the (then orphaned) tap with the next recording or at teardown.
        let _ = lock(&self.handle).send(Command::StopRecording);
        if let Some(t) = active.thread.take() {
            state.finishing.push(t);
        }
        Ok(active.job)
    }

    /// Engine teardown: finalises any recording and waits for every writer.
    pub(crate) fn record_shutdown(&self) {
        let threads: Vec<JoinHandle<()>> = {
            let mut state = lock(&self.recording);
            let mut threads = std::mem::take(&mut state.finishing);
            // Writers already told to stop must not wait for a render that will never come.
            if let Some(mut active) = state.active.take() {
                active.stop.store(STOP_NOW, Ordering::Release);
                threads.extend(active.thread.take());
            }
            threads
        };
        for t in threads {
            let _ = t.join();
        }
    }

    fn run_writer(&self, mut w: Writer) {
        let end = Self::drain(&mut w);
        let frames = w.wav.frames();
        let dropped = w.reader.dropped_frames();
        if !matches!(end, End::Stopped) {
            // Take the tap out of the engine and free the slot for a new recording.
            let _ = lock(&self.handle).send(Command::StopRecording);
            let mut state = lock(&self.recording);
            if state.active.as_ref().is_some_and(|a| a.job == w.job) {
                state.active = None;
            }
        }
        let path = w.path.display().to_string();
        let reason = match (&end, w.stop.load(Ordering::Acquire)) {
            (End::Limit, _) => "limit",
            (End::Failed(_), _) => "error",
            (End::Stopped, STOP) => "user",
            (End::Stopped, STOP_BACKGROUND) => "background",
            (End::Stopped, STOP_NOW) => "shutdown",
            (End::Stopped, _) => "engine",
        };
        let finished = w.wav.finish();
        #[expect(clippy::cast_precision_loss, reason = "frame counts far below 2^52")]
        let duration_secs = frames as f64 / f64::from(self.sample_rate);
        match (end, finished) {
            (End::Failed(e), _) | (_, Err(e)) => self.push_event(&json!({
                "type": "recordFailed", "job": w.job, "path": path,
                "message": format!("recording failed: {e}"),
                "durationSecs": duration_secs, "reason": reason,
            })),
            (end, Ok(bytes)) => self.push_event(&json!({
                "type": "recordStopped", "job": w.job, "path": path,
                "durationSecs": duration_secs, "frames": frames, "bytes": bytes,
                "overruns": dropped, "limitReached": matches!(end, End::Limit),
                "reason": reason,
            })),
        }
    }

    fn drain(w: &mut Writer) -> End {
        let mut buf: Vec<f32> = Vec::with_capacity(1 << 16);
        let mut last_sync = Instant::now();
        let mut stop_seen: Option<Instant> = None;
        loop {
            // Read the flags before draining, so nothing pushed before them is left behind.
            let closed = w.reader.is_closed();
            let stop = w.stop.load(Ordering::Acquire);
            buf.clear();
            w.reader.read_into(&mut buf);
            if !buf.is_empty() {
                match w.wav.write_interleaved(&buf) {
                    Ok(()) => {}
                    Err(MediaError::InvalidInput(_)) => return End::Limit,
                    Err(e) => return End::Failed(e),
                }
            }
            if closed || stop == STOP_NOW {
                return End::Stopped;
            }
            if (stop == STOP || stop == STOP_BACKGROUND)
                && stop_seen.get_or_insert_with(Instant::now).elapsed() > STOP_GRACE
            {
                return End::Stopped;
            }
            if last_sync.elapsed() >= SYNC_EVERY {
                if let Err(e) = w.wav.sync() {
                    return End::Failed(e);
                }
                last_sync = Instant::now();
            }
            if buf.is_empty() {
                thread::sleep(POLL);
            }
        }
    }
}
