//! The object behind the opaque `SsaEngine*`: control-side state, background loaders,
//! the event queue and the device stream that owns the realtime half while running.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicPtr, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, Weak};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::json;
use ssa_core::{
    BeatInfo, Command, Engine, EngineConfig, EngineHandle, EngineSnapshot, create_engine,
};
use ssa_dsp::AudioBuffer;
use ssa_io::{AudioRenderer, CueRouting, OutputBlock, OutputConfig, OutputStream, start_output};

use crate::command::{Action, Limits};
use crate::error::{
    FfiError, FfiResult, SSA_ERR_ALREADY_RUNNING, SSA_ERR_BUSY, SSA_ERR_DEVICE,
    SSA_ERR_INVALID_ARGUMENT, SSA_ERR_QUEUE_FULL,
};
use crate::instruments::{self, KitState};
use crate::pattern::{PatternPlayer, PatternState};
use crate::preview::PreviewState;
use crate::recording::RecordingState;
use crate::snapshot::{self, SsaOutputInfo, SsaSnapshot};
use crate::zones::{InstrumentVoice, VoiceTable};

/// Events kept for `ssa_poll_events` before the oldest are dropped.
const MAX_PENDING_EVENTS: usize = 1024;
/// How long a background load retries a full command queue.
const LOAD_RETRY: Duration = Duration::from_secs(2);
/// How long `stop` waits for the device thread to hand the engine back.
const STOP_TIMEOUT: Duration = Duration::from_secs(2);
/// Platter rate limit for `scratchMove` (± normal speed multiples).
const MAX_SCRATCH_RATE: f64 = 16.0;

/// Locks ignoring poisoning: every guarded value stays consistent between statements,
/// and a panic already turned into `SSA_ERR_PANIC` must not wedge the engine.
pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Where the realtime [`Engine`] lives while no device stream owns it.
///
/// Lock-free hand-over: the renderer puts the engine back from its `Drop` (possibly on the
/// audio thread), which is a single atomic swap; no allocation, no lock.
#[derive(Debug, Default)]
pub(crate) struct EngineSlot(AtomicPtr<Engine>);

impl EngineSlot {
    fn put(&self, engine: Box<Engine>) {
        let old = self.0.swap(Box::into_raw(engine), Ordering::AcqRel);
        if !old.is_null() {
            // SAFETY: every non-null pointer in the slot comes from `Box::into_raw` above and
            // is owned by the slot alone; the swap removed it, so we are its only owner.
            drop(unsafe { Box::from_raw(old) });
        }
    }

    fn take(&self) -> Option<Box<Engine>> {
        let p = self.0.swap(ptr::null_mut(), Ordering::AcqRel);
        if p.is_null() {
            None
        } else {
            // SAFETY: see `put`: the pointer came from `Box::into_raw` and the swap made us
            // its unique owner.
            Some(unsafe { Box::from_raw(p) })
        }
    }

    fn is_home(&self) -> bool {
        !self.0.load(Ordering::Acquire).is_null()
    }
}

impl Drop for EngineSlot {
    fn drop(&mut self) {
        drop(self.take());
    }
}

/// Adapter between `ssa-io` and the engine; returns the engine to its slot when dropped.
struct SlotRenderer {
    engine: Option<Box<Engine>>,
    home: Arc<EngineSlot>,
}

impl AudioRenderer for SlotRenderer {
    fn render(&mut self, out: &mut OutputBlock<'_>) {
        if let Some(engine) = self.engine.as_mut() {
            engine.render(
                out.master_left,
                out.master_right,
                out.cue_left,
                out.cue_right,
            );
        }
    }
}

impl Drop for SlotRenderer {
    fn drop(&mut self) {
        if let Some(engine) = self.engine.take() {
            self.home.put(engine);
        }
    }
}

/// Analysis kept per deck for `ssa_deck_peaks`.
#[cfg_attr(not(feature = "analysis"), allow(dead_code))]
#[derive(Debug, Default, Clone)]
pub(crate) struct DeckPeaks {
    /// Peak bins per second of audio.
    pub(crate) rate: f64,
    /// `[low, mid, high, overall]`, each one value per bin, normalised `0..1`.
    pub(crate) bands: [Vec<f32>; 4],
}

/// Mixer values the engine telemetry does not report, mirrored from commands.
#[derive(Debug)]
struct Mirror {
    pfl: Vec<bool>,
    crossfader: f32,
    scratch_last: Vec<Option<Instant>>,
}

/// Control-side state shared with loader threads.
pub(crate) struct Shared {
    pub(crate) handle: Mutex<EngineHandle>,
    events: Mutex<VecDeque<String>>,
    next_job: AtomicI32,
    pub(crate) limits: Limits,
    pub(crate) sample_rate: u32,
    mirror: Mutex<Mirror>,
    peaks: Mutex<Vec<Option<DeckPeaks>>>,
    deck_generation: Vec<AtomicU64>,
    pad_cache: Mutex<HashMap<PathBuf, Weak<AudioBuffer>>>,
    /// Acervo zone buffers by path (truncated decodes, separate from `pad_cache`).
    pub(crate) zone_cache: Mutex<HashMap<PathBuf, Weak<AudioBuffer>>>,
    instrument_kit: Mutex<KitState>,
    /// Instrument pads holding Acervo samples. Locked while their commands are sent, so the
    /// synthesised kit and zone loads never interleave on a pad.
    pub(crate) voices: Mutex<VoiceTable>,
    /// Bumped by every load/reset of a voice; older jobs see they were superseded.
    pub(crate) voice_generation: [AtomicU64; InstrumentVoice::COUNT],
    pub(crate) preview: Mutex<PreviewState>,
    pub(crate) preview_generation: AtomicU64,
    pub(crate) recording: Mutex<RecordingState>,
    pub(crate) pattern: Mutex<PatternState>,
    /// The pattern scheduler runs on its own thread (off: the caller drives `ssa_pattern_tick`).
    pub(crate) pattern_auto_tick: AtomicBool,
    pub(crate) pattern_thread: AtomicBool,
}

#[derive(Debug, Default)]
struct OutputState {
    stream: Option<OutputStream>,
    routing: CueRouting,
    buffer_frames: Option<u32>,
    device_name: Option<String>,
}

/// The engine as seen through the C ABI.
pub struct SsaEngine {
    pub(crate) shared: Arc<Shared>,
    slot: Arc<EngineSlot>,
    output: Mutex<OutputState>,
    running: AtomicBool,
    last_xruns: AtomicU64,
    last_stream_errors: AtomicU64,
}

impl std::fmt::Debug for SsaEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SsaEngine")
            .field("sample_rate", &self.shared.sample_rate)
            .field("limits", &self.shared.limits)
            .field("running", &self.running.load(Ordering::Relaxed))
            .finish_non_exhaustive()
    }
}

/// Rate of the system's default output device, if one can be queried.
pub(crate) fn default_output_sample_rate() -> Option<u32> {
    use cpal::traits::{DeviceTrait, HostTrait};
    let device = cpal::default_host().default_output_device()?;
    device.default_output_config().ok().map(|c| c.sample_rate())
}

fn routing_code(r: CueRouting) -> u32 {
    match r {
        CueRouting::MasterOnly => crate::SSA_ROUTING_MASTER_ONLY,
        CueRouting::SplitMono => crate::SSA_ROUTING_SPLIT_MONO,
        CueRouting::FourChannel => crate::SSA_ROUTING_FOUR_CHANNEL,
    }
}

impl SsaEngine {
    pub(crate) fn new(mut config: EngineConfig) -> Self {
        let limits = Limits {
            decks: config.decks,
            pads: config.pads,
        };
        // The preview pads always exist, outside what commands may address.
        config.pads = config.pads.max(instruments::ENGINE_PADS);
        let sample_rate = config.sample_rate;
        let decks = config.decks;
        let (handle, engine) = create_engine(config);
        let slot = Arc::new(EngineSlot::default());
        slot.put(Box::new(engine));
        Self {
            shared: Arc::new(Shared {
                handle: Mutex::new(handle),
                events: Mutex::new(VecDeque::new()),
                next_job: AtomicI32::new(1),
                limits,
                sample_rate,
                mirror: Mutex::new(Mirror {
                    pfl: vec![false; decks],
                    crossfader: 0.0,
                    scratch_last: vec![None; decks],
                }),
                peaks: Mutex::new(vec![None; decks]),
                deck_generation: (0..decks).map(|_| AtomicU64::new(0)).collect(),
                pad_cache: Mutex::new(HashMap::new()),
                zone_cache: Mutex::new(HashMap::new()),
                instrument_kit: Mutex::new(KitState::Empty),
                voices: Mutex::new(VoiceTable::default()),
                voice_generation: std::array::from_fn(|_| AtomicU64::new(0)),
                preview: Mutex::new(PreviewState::default()),
                preview_generation: AtomicU64::new(0),
                recording: Mutex::new(RecordingState::default()),
                pattern: Mutex::new(PatternState::new(sample_rate)),
                pattern_auto_tick: AtomicBool::new(true),
                pattern_thread: AtomicBool::new(false),
            }),
            slot,
            output: Mutex::new(OutputState::default()),
            running: AtomicBool::new(false),
            last_xruns: AtomicU64::new(0),
            last_stream_errors: AtomicU64::new(0),
        }
    }

    // ----- output -------------------------------------------------------------------

    pub(crate) fn start(
        &self,
        routing: CueRouting,
        buffer_frames: Option<u32>,
        device_name: Option<String>,
    ) -> FfiResult<()> {
        let mut out = lock(&self.output);
        if out.stream.is_some() {
            return Err(FfiError::new(
                SSA_ERR_ALREADY_RUNNING,
                "output already running",
            ));
        }
        out.routing = routing;
        out.buffer_frames = buffer_frames;
        out.device_name = device_name;
        self.open(&mut out)
    }

    fn open(&self, out: &mut OutputState) -> FfiResult<()> {
        let engine = self.slot.take().ok_or_else(|| {
            FfiError::new(
                SSA_ERR_BUSY,
                "the realtime engine has not been released by the previous stream yet",
            )
        })?;
        let renderer = SlotRenderer {
            engine: Some(engine),
            home: Arc::clone(&self.slot),
        };
        let config = OutputConfig {
            device_name: out.device_name.clone(),
            buffer_frames: out.buffer_frames,
            sample_rate: Some(self.shared.sample_rate),
            routing: out.routing,
        };
        // On error the renderer is dropped inside `start_output`, putting the engine back.
        let stream = start_output(config, renderer)
            .map_err(|e| FfiError::new(SSA_ERR_DEVICE, e.to_string()))?;
        out.stream = Some(stream);
        self.running.store(true, Ordering::Release);
        self.last_xruns.store(0, Ordering::Relaxed);
        self.last_stream_errors.store(0, Ordering::Relaxed);
        Ok(())
    }

    /// Stops the device (no-op when stopped) and waits for the engine to come home.
    pub(crate) fn stop(&self) -> FfiResult<()> {
        let mut out = lock(&self.output);
        self.close(&mut out)
    }

    fn close(&self, out: &mut OutputState) -> FfiResult<()> {
        if let Some(stream) = out.stream.take() {
            self.last_xruns.store(stream.xruns(), Ordering::Relaxed);
            self.last_stream_errors
                .store(stream.stream_errors(), Ordering::Relaxed);
            drop(stream);
        }
        self.running.store(false, Ordering::Release);
        let deadline = Instant::now() + STOP_TIMEOUT;
        while !self.slot.is_home() {
            if Instant::now() > deadline {
                return Err(FfiError::new(
                    SSA_ERR_BUSY,
                    "device thread did not release the engine in time",
                ));
            }
            thread::sleep(Duration::from_millis(1));
        }
        Ok(())
    }

    /// Changes the routing, restoring the previous stream if the new route fails.
    pub(crate) fn set_routing(&self, routing: CueRouting) -> FfiResult<()> {
        let mut out = lock(&self.output);
        let previous = out.routing;
        if previous == routing {
            return Ok(());
        }
        if out.stream.is_none() {
            out.routing = routing;
            return Ok(());
        }
        self.close(&mut out)?;
        out.routing = routing;
        if let Err(error) = self.open(&mut out) {
            out.routing = previous;
            if let Err(restore) = self.open(&mut out) {
                return Err(FfiError::new(
                    error.code,
                    format!(
                        "{}; could not restore the previous output: {}",
                        error.message, restore.message
                    ),
                ));
            }
            return Err(error);
        }
        Ok(())
    }

    pub(crate) fn output_info(&self) -> SsaOutputInfo {
        let out = lock(&self.output);
        let mut info = SsaOutputInfo {
            routing: routing_code(out.routing),
            sample_rate: self.shared.sample_rate,
            ..SsaOutputInfo::default()
        };
        if let Some(s) = &out.stream {
            let i = s.info();
            info.running = 1;
            info.sample_rate = i.sample_rate;
            info.channels = u32::from(i.channels);
            info.buffer_frames = i.buffer_frames.unwrap_or(0);
            info.xruns = s.xruns();
            info.stream_errors = s.stream_errors();
            snapshot::write_name(&mut info.device_name, &i.device_name);
        } else {
            info.xruns = self.last_xruns.load(Ordering::Relaxed);
            info.stream_errors = self.last_stream_errors.load(Ordering::Relaxed);
        }
        info
    }

    /// Renders `frames` on the calling thread while no device is running (tests, offline
    /// bounce, or pumping commands before the first start). `None` buffers are discarded.
    pub(crate) fn render_offline(
        &self,
        frames: usize,
        mut outs: [Option<&mut [f32]>; 4],
    ) -> FfiResult<()> {
        let _out = lock(&self.output);
        if self.running.load(Ordering::Acquire) {
            return Err(FfiError::new(
                SSA_ERR_BUSY,
                "cannot render offline while the output is running",
            ));
        }
        let mut engine = self
            .slot
            .take()
            .ok_or_else(|| FfiError::new(SSA_ERR_BUSY, "engine not available"))?;
        let [mut ml, mut mr, mut cl, mut cr] =
            std::array::from_fn::<Vec<f32>, 4, _>(|_| vec![0.0; frames]);
        engine.render(&mut ml, &mut mr, &mut cl, &mut cr);
        for (dst, src) in outs.iter_mut().zip([&ml, &mr, &cl, &cr]) {
            if let Some(dst) = dst {
                let n = dst.len().min(frames);
                dst[..n].copy_from_slice(&src[..n]);
            }
        }
        self.slot.put(engine);
        Ok(())
    }

    // ----- commands -----------------------------------------------------------------

    /// Executes one parsed action. Returns a job id (> 0) for loads, else 0.
    pub(crate) fn dispatch(&self, action: Action, at_frame: Option<u64>) -> FfiResult<i32> {
        match action {
            Action::Send(cmds) => self.shared.send_all(cmds, at_frame).map(|()| 0),
            Action::ScratchMove { deck, delta_secs } => {
                self.scratch_move(deck, delta_secs).map(|()| 0)
            }
            Action::Sync {
                deck,
                master,
                max_range,
            } => {
                let master = match master {
                    Some(m) => m,
                    None => self.shared.pick_sync_master(deck)?,
                };
                self.shared.check_sync_range(deck, master, max_range)?;
                self.shared
                    .send_all(
                        vec![Command::Sync {
                            deck,
                            master,
                            max_range,
                        }],
                        at_frame,
                    )
                    .map(|()| 0)
            }
            Action::Routing(r) => self.set_routing(r).map(|()| 0),
            Action::Bpm(bpm) => {
                self.shared.send_all(vec![Command::SetBpm(bpm)], at_frame)?;
                PatternPlayer::set_cps(&self.shared, bpm / 240.0)?;
                Ok(0)
            }
            Action::PatternCps(cps) => {
                PatternPlayer::set_cps(&self.shared, cps)?;
                self.shared
                    .send_all(vec![Command::SetBpm(cps * 240.0)], None)?;
                Ok(0)
            }
            Action::PatternSchedule {
                slot,
                pattern,
                quantize,
                restart,
            } => {
                PatternPlayer::schedule(&self.shared, slot, pattern, quantize, restart);
                Ok(0)
            }
            Action::PatternStop(slot) => {
                PatternPlayer::stop(&self.shared, slot);
                Ok(0)
            }
            Action::PatternStopAll => {
                PatternPlayer::stop_all(&self.shared);
                Ok(0)
            }
            Action::Silence => {
                PatternPlayer::silence(&self.shared);
                Ok(0)
            }
            Action::PatternSoundMap(bank, map) => {
                PatternPlayer::set_sound_map(&self.shared, bank, map).map(|()| 0)
            }
            Action::LoadDeckFile {
                deck,
                path,
                bpm,
                first_beat_secs,
            } => Shared::load_deck_file(&self.shared, deck, path, bpm, first_beat_secs),
            Action::LoadPadFile {
                pad,
                path,
                start_secs,
                end_secs,
            } => Shared::load_pad_file(&self.shared, pad, path, start_secs, end_secs),
            Action::PrepareInstruments => Shared::prepare_instruments(&self.shared),
            Action::LoadInstrumentZones { voice, zones } => {
                Shared::load_instrument_zones(&self.shared, voice, zones)
            }
            Action::ResetInstrumentVoice(voice) => {
                Shared::reset_instrument_voice(&self.shared, voice)
            }
            Action::PreviewPlay {
                path,
                start_secs,
                max_secs,
            } => Shared::preview_play(&self.shared, path, start_secs, max_secs),
            Action::PreviewStop => {
                self.shared.preview_stop();
                Ok(0)
            }
            Action::RecordStart { path, format } => {
                Shared::record_start(&self.shared, path, format)
            }
            Action::RecordStop(reason) => self.shared.record_stop(reason),
        }
    }

    /// Estimates the scratch rate using the time since the last move, and carries the
    /// original displacement to the audio thread so the estimated rate cannot overshoot it.
    pub(crate) fn scratch_move(&self, deck: usize, delta_secs: f64) -> FfiResult<()> {
        let now = Instant::now();
        let dt = {
            let mut m = lock(&self.shared.mirror);
            let last = m
                .scratch_last
                .get_mut(deck)
                .ok_or_else(|| FfiError::invalid("deck out of range"))?;
            let dt = last.map_or(1.0 / 60.0, |t| now.duration_since(t).as_secs_f64());
            *last = Some(now);
            dt.clamp(0.001, 0.05)
        };
        let rate = (delta_secs / dt).clamp(-MAX_SCRATCH_RATE, MAX_SCRATCH_RATE);
        self.shared.send_all(
            vec![Command::ScratchMove {
                deck,
                delta_secs,
                rate,
            }],
            None,
        )
    }

    pub(crate) fn snapshot(&self, out: &mut SsaSnapshot) {
        let snap: EngineSnapshot = {
            let mut h = lock(&self.shared.handle);
            h.collect_garbage();
            h.snapshot()
        };
        let m = lock(&self.shared.mirror);
        snapshot::fill(&snap, &m.pfl, m.crossfader, out);
        drop(m);
        out.sample_rate = self.shared.sample_rate;
        out.running = u32::from(self.running.load(Ordering::Acquire));
        // Never wait on a stream being (re)started just to read counters.
        if let Ok(o) = self.output.try_lock()
            && let Some(s) = &o.stream
        {
            self.last_xruns.store(s.xruns(), Ordering::Relaxed);
            self.last_stream_errors
                .store(s.stream_errors(), Ordering::Relaxed);
        }
        out.xruns = self.last_xruns.load(Ordering::Relaxed);
        out.stream_errors = self.last_stream_errors.load(Ordering::Relaxed);
    }

    pub(crate) fn collect_garbage(&self) -> usize {
        lock(&self.shared.handle).collect_garbage()
    }
}

impl Drop for SsaEngine {
    fn drop(&mut self) {
        // Stop the device before the slot can be freed (the slot outlives us via the Arc anyway).
        let mut out = lock(&self.output);
        drop(out.stream.take());
        drop(out);
        // No block renders any more: finalise the recording with what is queued.
        self.shared.record_shutdown();
    }
}

impl Shared {
    pub(crate) fn push_event(&self, event: &serde_json::Value) {
        let mut q = lock(&self.events);
        if q.len() >= MAX_PENDING_EVENTS {
            q.pop_front();
        }
        q.push_back(event.to_string());
    }

    /// Moves complete JSON lines into `buf`; returns bytes written (without the final NUL).
    pub(crate) fn poll_events(&self, buf: &mut [u8]) -> FfiResult<usize> {
        let mut q = lock(&self.events);
        let mut written = 0;
        while let Some(line) = q.front() {
            let need = line.len() + 1; // + '\n'
            if written + need + 1 > buf.len() {
                if written == 0 {
                    return Err(FfiError::new(
                        crate::error::SSA_ERR_BUFFER_TOO_SMALL,
                        format!("next event needs {} bytes", need + 1),
                    ));
                }
                break;
            }
            buf[written..written + line.len()].copy_from_slice(line.as_bytes());
            buf[written + line.len()] = b'\n';
            written += need;
            q.pop_front();
        }
        if let Some(nul) = buf.get_mut(written) {
            *nul = 0;
        }
        Ok(written)
    }

    pub(crate) fn send_all(&self, cmds: Vec<Command>, at_frame: Option<u64>) -> FfiResult<()> {
        let mut h = lock(&self.handle);
        for cmd in cmds {
            let mirror_update = match &cmd {
                Command::SetPfl { deck, on } => Some((Some((*deck, *on)), None, None)),
                Command::SetCrossfader(v) => Some((None, Some(*v), None)),
                Command::ScratchStart { deck } => Some((None, None, Some(*deck))),
                _ => None,
            };
            let sent = match at_frame {
                Some(f) => h.send_at(f, cmd),
                None => h.send(cmd),
            };
            if sent.is_err() {
                return Err(FfiError::new(SSA_ERR_QUEUE_FULL, "command queue full"));
            }
            if let Some((pfl, xf, scratch)) = mirror_update {
                let mut m = lock(&self.mirror);
                if let Some((deck, on)) = pfl
                    && let Some(p) = m.pfl.get_mut(deck)
                {
                    *p = on;
                }
                if let Some(v) = xf {
                    m.crossfader = v;
                }
                if let Some(deck) = scratch
                    && let Some(s) = m.scratch_last.get_mut(deck)
                {
                    *s = Some(Instant::now());
                }
            }
        }
        Ok(())
    }

    fn pick_sync_master(&self, deck: usize) -> FfiResult<usize> {
        let snap = lock(&self.handle).snapshot();
        let candidates = snap
            .decks
            .iter()
            .enumerate()
            .filter(|&(i, d)| i != deck && d.loaded && d.effective_bpm.is_some());
        let mut fallback = None;
        for (i, d) in candidates {
            if d.playing {
                return Ok(i);
            }
            fallback.get_or_insert(i);
        }
        fallback.ok_or_else(|| {
            FfiError::new(
                SSA_ERR_INVALID_ARGUMENT,
                "no other deck with a beatgrid to sync to",
            )
        })
    }

    /// Refuses a SYNC whose octave-folded tempo ratio would leave `1 ± max_range` (the engine
    /// refuses it too, silently; this turns the refusal into an error message for the UI).
    fn check_sync_range(
        &self,
        deck: usize,
        master: usize,
        max_range: Option<f64>,
    ) -> FfiResult<()> {
        let Some(range) = max_range else {
            return Ok(());
        };
        let snap = lock(&self.handle).snapshot();
        let (Some(d), Some(m)) = (snap.decks.get(deck), snap.decks.get(master)) else {
            return Ok(());
        };
        let own = d.effective_bpm.map(|bpm| bpm / d.tempo.max(1e-9));
        let (Some(own), Some(target)) = (own, m.effective_bpm) else {
            return Ok(());
        };
        if ssa_core::sync_tempo_ratio(target / own, Some(range)).is_none() {
            return Err(FfiError::invalid(format!(
                "sync out of pitch range: {own:.1} BPM cannot reach {target:.1} BPM within ±{:.0} %",
                range * 100.0
            )));
        }
        Ok(())
    }

    pub(crate) fn next_job(&self) -> i32 {
        self.next_job.fetch_add(1, Ordering::Relaxed)
    }

    fn prepare_instruments(this: &Arc<Self>) -> FfiResult<i32> {
        if this.limits.pads < instruments::REQUIRED_PADS {
            return Err(FfiError::invalid(format!(
                "the instrument kit needs at least {} sampler slots",
                instruments::REQUIRED_PADS,
            )));
        }
        let job = this.next_job();
        {
            let mut state = lock(&this.instrument_kit);
            match &mut *state {
                KitState::Ready => {
                    this.push_event(&json!({"type":"instrumentKitReady","job":job}));
                    return Ok(job);
                }
                KitState::Preparing(waiters) => {
                    waiters.push(job);
                    return Ok(job);
                }
                KitState::Empty => *state = KitState::Preparing(vec![job]),
            }
        }
        let shared = Arc::clone(this);
        if thread::Builder::new()
            .name("ssa-prepare-instruments".into())
            .spawn(move || {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    shared.load_instrument_pads()
                }));
                let error = match result {
                    Ok(true) => None,
                    Ok(false) => Some("command queue full while preparing the instrument kit"),
                    Err(_) => Some("instrument kit preparation failed"),
                };
                shared.finish_instrument_kit(error);
            })
            .is_err()
        {
            this.finish_instrument_kit(Some("could not start the instrument kit worker"));
        }
        Ok(job)
    }

    /// Loads the synthesised kit, leaving pads that already hold Acervo samples alone.
    fn load_instrument_pads(&self) -> bool {
        for slot in instruments::pads() {
            let voices = lock(&self.voices);
            if voices.is_overridden(slot.id) {
                continue;
            }
            if !self.send_synth(slot) {
                return false;
            }
            drop(voices);
        }
        true
    }

    fn finish_instrument_kit(&self, error: Option<&str>) {
        let state = if error.is_some() {
            KitState::Empty
        } else {
            KitState::Ready
        };
        let KitState::Preparing(waiters) =
            std::mem::replace(&mut *lock(&self.instrument_kit), state)
        else {
            return;
        };
        for job in waiters {
            match error {
                Some(message) => self
                    .push_event(&json!({"type":"instrumentKitFailed","job":job,"message":message})),
                None => self.push_event(&json!({"type":"instrumentKitReady","job":job})),
            }
        }
    }

    /// Sends a command built by `first`, retrying a full queue for up to [`LOAD_RETRY`].
    pub(crate) fn send_retrying(
        &self,
        first: impl FnOnce(&mut EngineHandle) -> Result<(), Command>,
    ) -> bool {
        let deadline = Instant::now() + LOAD_RETRY;
        let mut pending = match first(&mut lock(&self.handle)) {
            Ok(()) => return true,
            Err(cmd) => cmd,
        };
        loop {
            if Instant::now() > deadline {
                return false;
            }
            thread::sleep(Duration::from_millis(5));
            match lock(&self.handle).send(pending) {
                Ok(()) => return true,
                Err(cmd) => pending = cmd,
            }
        }
    }

    pub(crate) fn load_deck_file(
        this: &Arc<Self>,
        deck: usize,
        path: String,
        bpm: f64,
        first_beat_secs: f64,
    ) -> FfiResult<i32> {
        let job = this.next_job();
        let generation = this.deck_generation[deck].fetch_add(1, Ordering::AcqRel) + 1;
        if let Some(p) = lock(&this.peaks).get_mut(deck) {
            *p = None;
        }
        let shared = Arc::clone(this);
        thread::Builder::new()
            .name("ssa-load-deck".into())
            .spawn(move || {
                let s = Arc::clone(&shared);
                let run = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
                    s.run_deck_load(job, deck, &path, bpm, first_beat_secs, generation);
                }));
                if run.is_err() {
                    shared.push_event(&json!({"type":"loadFailed","job":job,"target":"deck","deck":deck,"message":"panic while loading"}));
                }
            })
            .map_err(|e| FfiError::new(crate::error::SSA_ERR_MEDIA, format!("cannot spawn loader: {e}")))?;
        Ok(job)
    }

    fn is_current(&self, deck: usize, generation: u64) -> bool {
        self.deck_generation[deck].load(Ordering::Acquire) == generation
    }

    #[expect(
        clippy::result_large_err,
        reason = "the rejected command is handed back for retry, control thread only"
    )]
    fn run_deck_load(
        &self,
        job: i32,
        deck: usize,
        path: &str,
        bpm: f64,
        first_beat_secs: f64,
        generation: u64,
    ) {
        let audio = match ssa_media::decode_file(Path::new(path)) {
            Ok(b) => Arc::new(b),
            Err(e) => {
                self.push_event(&json!({"type":"loadFailed","job":job,"target":"deck","deck":deck,"message":e.to_string()}));
                return;
            }
        };
        #[cfg(feature = "analysis")]
        let mut analysis = (bpm <= 0.0).then(|| ssa_analysis::analyze_track(&audio));
        let beat = if bpm > 0.0 {
            Some(BeatInfo {
                bpm,
                first_beat_secs,
            })
        } else {
            #[cfg(feature = "analysis")]
            {
                analysis
                    .as_ref()
                    .and_then(|a| a.beatgrid.as_ref())
                    .map(|g| BeatInfo {
                        bpm: g.bpm,
                        first_beat_secs: g.first_beat_secs,
                    })
            }
            #[cfg(not(feature = "analysis"))]
            {
                None
            }
        };
        if !self.is_current(deck, generation) {
            self.push_event(&json!({"type":"loadSuperseded","job":job,"deck":deck}));
            return;
        }
        let a = Arc::clone(&audio);
        if !self.send_retrying(|h| h.load_deck(deck, a, beat)) {
            self.push_event(&json!({"type":"loadFailed","job":job,"target":"deck","deck":deck,"message":"command queue full (is the output running?)"}));
            return;
        }
        self.push_event(&json!({
            "type": "deckLoaded",
            "job": job,
            "deck": deck,
            "durationSecs": audio.duration_secs(),
            "sampleRate": audio.sample_rate,
            "bpm": beat.map(|b| b.bpm),
            "firstBeatSecs": beat.map(|b| b.first_beat_secs),
        }));
        #[cfg(feature = "analysis")]
        {
            let a = analysis
                .take()
                .unwrap_or_else(|| ssa_analysis::analyze_track(&audio));
            if !self.is_current(deck, generation) {
                return;
            }
            let fpb = a.peaks.frames_per_bin.max(1);
            #[expect(clippy::cast_precision_loss, reason = "bin sizes are small")]
            let rate = f64::from(audio.sample_rate) / fpb as f64;
            let mut bands: [Vec<f32>; 4] = Default::default();
            for b in &a.peaks.bins {
                for (dst, v) in bands.iter_mut().zip(b) {
                    dst.push(*v);
                }
            }
            bands[3].clone_from(&a.peaks.overall);
            let bins = bands[3].len();
            if let Some(p) = lock(&self.peaks).get_mut(deck) {
                *p = Some(DeckPeaks { rate, bands });
            }
            self.push_event(&json!({
                "type": "deckAnalysis",
                "job": job,
                "deck": deck,
                "bpm": a.beatgrid.as_ref().map(|g| g.bpm),
                "firstBeatSecs": a.beatgrid.as_ref().map(|g| g.first_beat_secs),
                "beatConfidence": a.beatgrid.as_ref().map(|g| g.confidence),
                "key": a.key.as_ref().map(ssa_analysis::KeyEstimate::camelot),
                "keyName": a.key.as_ref().map(ssa_analysis::KeyEstimate::name),
                "loudnessLufs": a.loudness_lufs,
                "truePeakDbtp": a.true_peak_dbtp,
                "peaksRate": rate,
                "peaksCount": bins,
            }));
        }
    }

    pub(crate) fn deck_peaks(&self, deck: usize) -> Option<DeckPeaks> {
        lock(&self.peaks).get(deck).cloned().flatten()
    }

    pub(crate) fn load_pad_file(
        this: &Arc<Self>,
        pad: usize,
        path: String,
        start_secs: f64,
        end_secs: f64,
    ) -> FfiResult<i32> {
        let job = this.next_job();
        let shared = Arc::clone(this);
        thread::Builder::new()
            .name("ssa-load-pad".into())
            .spawn(move || {
                let s = Arc::clone(&shared);
                let run = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
                    s.run_pad_load(job, pad, &path, start_secs, end_secs);
                }));
                if run.is_err() {
                    shared.push_event(&json!({"type":"loadFailed","job":job,"target":"pad","pad":pad,"message":"panic while loading"}));
                }
            })
            .map_err(|e| FfiError::new(crate::error::SSA_ERR_MEDIA, format!("cannot spawn loader: {e}")))?;
        Ok(job)
    }

    /// Decodes once per path while any pad still uses the buffer (chops share one source).
    fn decode_shared(&self, path: &Path) -> Result<Arc<AudioBuffer>, ssa_media::MediaError> {
        if let Some(buf) = lock(&self.pad_cache).get(path).and_then(Weak::upgrade) {
            return Ok(buf);
        }
        let buf = Arc::new(ssa_media::decode_file(path)?);
        let mut cache = lock(&self.pad_cache);
        cache.retain(|_, w| w.strong_count() > 0);
        cache.insert(path.to_path_buf(), Arc::downgrade(&buf));
        Ok(buf)
    }

    #[expect(
        clippy::result_large_err,
        reason = "the rejected command is handed back for retry, control thread only"
    )]
    fn run_pad_load(&self, job: i32, pad: usize, path: &str, start_secs: f64, end_secs: f64) {
        let audio = match self.decode_shared(Path::new(path)) {
            Ok(b) => b,
            Err(e) => {
                self.push_event(&json!({"type":"loadFailed","job":job,"target":"pad","pad":pad,"message":e.to_string()}));
                return;
            }
        };
        let frames = audio.frames();
        let sr = f64::from(audio.sample_rate);
        #[expect(
            clippy::cast_possible_truncation,
            clippy::cast_sign_loss,
            reason = "clamped to the buffer"
        )]
        let to_frame = |secs: f64| ((secs.max(0.0) * sr).round() as usize).min(frames);
        let start = to_frame(start_secs);
        let end = if end_secs > start_secs.max(0.0) {
            to_frame(end_secs)
        } else {
            frames
        };
        if end <= start {
            self.push_event(&json!({"type":"loadFailed","job":job,"target":"pad","pad":pad,"message":"empty region"}));
            return;
        }
        let a = Arc::clone(&audio);
        if !self.send_retrying(|h| {
            h.send(Command::LoadPad {
                pad,
                audio: a,
                start,
                end,
            })
        }) {
            self.push_event(&json!({"type":"loadFailed","job":job,"target":"pad","pad":pad,"message":"command queue full (is the output running?)"}));
            return;
        }
        #[expect(clippy::cast_precision_loss, reason = "frame counts far below 2^52")]
        let secs = (end - start) as f64 / sr;
        self.push_event(&json!({"type":"padLoaded","job":job,"pad":pad,"durationSecs":secs,"sampleRate":audio.sample_rate}));
    }
}
