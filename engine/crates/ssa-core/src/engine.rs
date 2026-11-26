//! The audio-thread side ([`Engine`]) and the control side ([`EngineHandle`]).

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use rtrb::{Consumer, Producer, RingBuffer};
use ssa_dsp::{
    AudioBuffer, CrossfaderCurve, DjFilter, IsolatorEq3, ParametricEq, PeakLimiter, Smoother,
    crossfader_gains,
};
use ssa_stretch::{KeylockStretcher, StretchQuality};

use crate::command::{BeatInfo, Command, DeckId, Event, Garbage, XfaderAssign};
use crate::deck::Deck;
use crate::record::RecordTap;
use crate::sampler::Sampler;
use crate::telemetry::{EngineSnapshot, Telemetry};
use crate::{EngineConfig, HOT_CUES};

/// Peak meters fall by this factor per block (~20 dB/s at 256 frames / 48 kHz).
const VU_DECAY: f32 = 0.93;
/// Capacity of the scheduled-event list (kept sorted; never grows).
const PENDING_CAPACITY: usize = 512;

struct Channel {
    trim: Smoother,
    fader: Smoother,
    eq: IsolatorEq3,
    filter: DjFilter,
    pfl: bool,
    assign: XfaderAssign,
    vu: f32,
}

/// Tags playback events so a transport stop also revokes events waiting in the ring
/// and in the sample-accurate schedule without taking space in either queue.
struct PlaybackEvent {
    cue: Event,
    epoch: u64,
}

impl PlaybackEvent {
    fn cancelled(&self, epoch: u64) -> bool {
        // These commands own no heap data, so removing them on the audio thread is safe.
        self.epoch != epoch
            && matches!(
                self.cue.command,
                Command::Play { .. }
                    | Command::Pause { .. }
                    | Command::CuePress { .. }
                    | Command::CueRelease { .. }
                    | Command::Jog { .. }
                    | Command::ScratchStart { .. }
                    | Command::Scratch { .. }
                    | Command::ScratchMove { .. }
                    | Command::ScratchEnd { .. }
                    | Command::JumpHotCue { .. }
                    | Command::PadOn { .. }
                    | Command::PadOff { .. }
                    | Command::NoteRepeat { .. }
            )
    }
}

/// Audio-thread half of the engine. Move it into the device callback and call
/// [`Engine::render`]; it never allocates, locks or frees after construction.
pub struct Engine {
    config: EngineConfig,
    commands: Consumer<PlaybackEvent>,
    garbage: Producer<Garbage>,
    telemetry: Arc<Telemetry>,
    pending: Vec<PlaybackEvent>,
    playback_epoch: Arc<AtomicU64>,
    applied_playback_epoch: u64,
    decks: Vec<Deck>,
    channels: Vec<Channel>,
    sampler: Sampler,
    crossfader: Smoother,
    curve: CrossfaderCurve,
    cue_mix: Smoother,
    cue_volume: Smoother,
    master_volume: Smoother,
    pads_volume: Smoother,
    master_eq: ParametricEq,
    cue_eq: ParametricEq,
    limiter: PeakLimiter,
    quantize: bool,
    frame: u64,
    deck_l: Vec<f32>,
    deck_r: Vec<f32>,
    pads_l: Vec<f32>,
    pads_r: Vec<f32>,
    preview_l: Vec<f32>,
    preview_r: Vec<f32>,
    vu_master: f32,
    vu_cue: f32,
    vu_pads: f32,
    record: Option<Box<RecordTap>>,
}

/// Control-side half: send commands, read telemetry, free what the audio thread returns.
pub struct EngineHandle {
    config: EngineConfig,
    commands: Producer<PlaybackEvent>,
    garbage: Consumer<Garbage>,
    telemetry: Arc<Telemetry>,
    playback_epoch: Arc<AtomicU64>,
}

/// Creates a connected engine pair.
#[must_use]
pub fn create_engine(config: EngineConfig) -> (EngineHandle, Engine) {
    let (cmd_tx, cmd_rx) = RingBuffer::new(config.command_capacity);
    let (gc_tx, gc_rx) = RingBuffer::new(config.command_capacity * 2);
    let telemetry = Arc::new(Telemetry::new(config.decks));
    let playback_epoch = Arc::new(AtomicU64::new(0));
    #[expect(
        clippy::cast_precision_loss,
        reason = "sample rates are far below 2^24"
    )]
    let sr = config.sample_rate as f32;
    let engine = Engine {
        commands: cmd_rx,
        garbage: gc_tx,
        telemetry: Arc::clone(&telemetry),
        pending: Vec::with_capacity(PENDING_CAPACITY),
        playback_epoch: Arc::clone(&playback_epoch),
        applied_playback_epoch: 0,
        decks: (0..config.decks)
            .map(|_| Deck::new(config.sample_rate, config.max_block))
            .collect(),
        channels: (0..config.decks)
            .map(|i| Channel {
                trim: Smoother::new(1.0, 20.0, sr),
                fader: Smoother::new(1.0, 10.0, sr),
                eq: IsolatorEq3::new(sr),
                filter: DjFilter::new(sr),
                pfl: false,
                assign: match i {
                    0 => XfaderAssign::A,
                    1 => XfaderAssign::B,
                    _ => XfaderAssign::Thru,
                },
                vu: 0.0,
            })
            .collect(),
        sampler: Sampler::new(config.sample_rate, config.pads, config.pad_voices),
        crossfader: Smoother::new(0.0, 5.0, sr),
        curve: CrossfaderCurve::Smooth,
        cue_mix: Smoother::new(0.0, 20.0, sr),
        cue_volume: Smoother::new(0.8, 20.0, sr),
        master_volume: Smoother::new(0.8, 20.0, sr),
        pads_volume: Smoother::new(0.8, 20.0, sr),
        master_eq: ParametricEq::new(sr),
        cue_eq: ParametricEq::new(sr),
        limiter: PeakLimiter::new(-1.0, 80.0, sr),
        quantize: true,
        frame: 0,
        deck_l: vec![0.0; config.max_block],
        deck_r: vec![0.0; config.max_block],
        pads_l: vec![0.0; config.max_block],
        pads_r: vec![0.0; config.max_block],
        preview_l: vec![0.0; config.max_block],
        preview_r: vec![0.0; config.max_block],
        vu_master: 0.0,
        vu_cue: 0.0,
        vu_pads: 0.0,
        record: None,
        config: config.clone(),
    };
    let handle = EngineHandle {
        config,
        commands: cmd_tx,
        garbage: gc_rx,
        telemetry,
        playback_epoch,
    };
    (handle, engine)
}

impl EngineHandle {
    /// Engine configuration.
    #[must_use]
    pub fn config(&self) -> &EngineConfig {
        &self.config
    }

    /// Queues a command for the next block. Returns it back if the queue is full.
    #[expect(
        clippy::result_large_err,
        reason = "the rejected command goes back to the caller to retry; only on the control thread"
    )]
    pub fn send(&mut self, command: Command) -> Result<(), Command> {
        self.send_event(Event {
            at_frame: None,
            command,
        })
    }

    /// Queues a command for an exact engine frame (sample-accurate pads and MIDI).
    #[expect(
        clippy::result_large_err,
        reason = "the rejected command goes back to the caller to retry; only on the control thread"
    )]
    pub fn send_at(&mut self, at_frame: u64, command: Command) -> Result<(), Command> {
        self.send_event(Event {
            at_frame: Some(at_frame),
            command,
        })
    }

    #[expect(
        clippy::result_large_err,
        reason = "the rejected command goes back to the caller to retry; only on the control thread"
    )]
    fn send_event(&mut self, event: Event) -> Result<(), Command> {
        self.collect_garbage();
        self.commands
            .push(PlaybackEvent {
                cue: event,
                epoch: self.playback_epoch.load(Ordering::Relaxed),
            })
            .map_err(|rtrb::PushError::Full(e)| e.cue.command)
    }

    /// Cancels earlier playback commands and silences the engine at the next render
    /// boundary, even if the queue is full. Tracks, pad samples and controls are retained.
    pub fn silence(&mut self) {
        self.playback_epoch.fetch_add(1, Ordering::Release);
    }

    /// Loads a track, building its stretcher here (off the audio thread).
    #[expect(
        clippy::result_large_err,
        reason = "the rejected command goes back to the caller to retry; only on the control thread"
    )]
    pub fn load_deck(
        &mut self,
        deck: DeckId,
        audio: Arc<AudioBuffer>,
        beat: Option<BeatInfo>,
    ) -> Result<(), Command> {
        let stretcher = Box::new(KeylockStretcher::new(
            audio.sample_rate,
            self.config.stretch_quality,
        ));
        self.send(Command::LoadDeck {
            deck,
            audio,
            beat,
            stretcher,
        })
    }

    /// Frees everything the audio thread has released. Called by `send`; call it
    /// periodically too (e.g. from the UI timer) when idle.
    pub fn collect_garbage(&mut self) -> usize {
        let mut n = 0;
        while let Ok(item) = self.garbage.pop() {
            drop(item);
            n += 1;
        }
        n
    }

    /// Reads the shared telemetry (no queue, no lock).
    #[must_use]
    pub fn snapshot(&self) -> EngineSnapshot {
        self.telemetry.snapshot()
    }
}

impl Engine {
    /// Sample rate the engine runs at.
    #[must_use]
    pub fn sample_rate(&self) -> u32 {
        self.config.sample_rate
    }

    /// Largest block [`Engine::render`] accepts in one call.
    #[must_use]
    pub fn max_block(&self) -> usize {
        self.config.max_block
    }

    fn give_back(garbage: &mut Producer<Garbage>, telemetry: &Telemetry, item: Garbage) {
        if let Err(rtrb::PushError::Full(item)) = garbage.push(item) {
            // Freeing here could block in the allocator; leaking one object is the lesser evil.
            std::mem::forget(item);
            telemetry.dropped_garbage.fetch_add(1, Ordering::Relaxed);
        }
    }

    fn drain_commands(&mut self) {
        self.apply_playback_barrier();
        while let Ok(event) = self.commands.pop() {
            if event.epoch != self.applied_playback_epoch {
                self.apply_playback_barrier();
            }
            if event.cancelled(self.applied_playback_epoch) {
                continue;
            }
            match event.cue.at_frame {
                Some(at) if at > self.frame => {
                    if self.pending.len() < self.pending.capacity() {
                        let idx = self
                            .pending
                            .partition_point(|e| e.cue.at_frame.unwrap_or(0) <= at);
                        self.pending.insert(idx, event);
                    } else {
                        self.apply(event.cue.command);
                    }
                }
                _ => self.apply(event.cue.command),
            }
        }
    }

    fn apply_playback_barrier(&mut self) {
        let epoch = self.playback_epoch.load(Ordering::Acquire);
        if self.applied_playback_epoch != epoch {
            self.applied_playback_epoch = epoch;
            self.pending.retain(|event| !event.cancelled(epoch));
            for deck in &mut self.decks {
                deck.silence();
            }
            self.sampler.silence();
        }
    }

    fn apply(&mut self, command: Command) {
        let Self {
            garbage, telemetry, ..
        } = self;
        let mut gc = |item| Self::give_back(garbage, telemetry, item);
        let quantize = self.quantize;
        let bpm = self.sampler.bpm();
        match command {
            Command::LoadDeck {
                deck,
                audio,
                beat,
                stretcher,
            } => match self.decks.get_mut(deck) {
                Some(d) => d.load(audio, beat, stretcher, &mut gc),
                None => {
                    gc(Garbage::Audio(audio));
                    gc(Garbage::Stretcher(stretcher));
                }
            },
            Command::UnloadDeck { deck } => {
                if let Some(d) = self.decks.get_mut(deck) {
                    d.unload(&mut gc);
                }
            }
            Command::Play { deck } => self.with_deck(deck, Deck::play),
            Command::Pause { deck } => self.with_deck(deck, Deck::pause),
            Command::CuePress { deck } => self.with_deck(deck, |d| d.cue_press(quantize)),
            Command::CueRelease { deck } => self.with_deck(deck, Deck::cue_release),
            Command::Seek { deck, secs } => self.with_deck(deck, |d| d.seek_secs(secs)),
            Command::SetTempo { deck, ratio } => self.with_deck(deck, |d| d.set_tempo(ratio)),
            Command::SetKeylock { deck, on } => self.with_deck(deck, |d| d.keylock = on),
            Command::Jog { deck, bend } => self.with_deck(deck, |d| d.set_bend(bend)),
            Command::ScratchStart { deck } => self.with_deck(deck, Deck::scratch_start),
            Command::Scratch { deck, rate } => self.with_deck(deck, |d| d.scratch(rate)),
            Command::ScratchMove {
                deck,
                delta_secs,
                rate,
            } => self.with_deck(deck, |d| d.scratch_move(delta_secs, rate)),
            Command::ScratchEnd { deck } => self.with_deck(deck, Deck::scratch_end),
            Command::SetHotCue { deck, slot } => {
                self.with_deck(deck, |d| d.set_hot_cue(slot, quantize))
            }
            Command::JumpHotCue { deck, slot } => self.with_deck(deck, |d| d.jump_hot_cue(slot)),
            Command::ClearHotCue { deck, slot } => self.with_deck(deck, |d| d.clear_hot_cue(slot)),
            Command::LoopBeats { deck, beats } => {
                self.with_deck(deck, |d| d.loop_beats(beats, quantize, bpm))
            }
            Command::LoopExit { deck } => self.with_deck(deck, Deck::loop_exit),
            Command::BeatJump { deck, beats } => self.with_deck(deck, |d| d.beat_jump(beats, bpm)),
            Command::Sync {
                deck,
                master,
                max_range,
            } => self.sync(deck, master, max_range),
            Command::SetTrim { deck, gain } => {
                self.with_channel(deck, |c| c.trim.set_target(gain.max(0.0)))
            }
            Command::SetEq {
                deck,
                low,
                mid,
                high,
            } => self.with_channel(deck, |c| c.eq.set_gains(low, mid, high)),
            Command::SetFilter { deck, value } => {
                self.with_channel(deck, |c| c.filter.set_knob(value))
            }
            Command::SetFader { deck, value } => {
                self.with_channel(deck, |c| c.fader.set_target(value.clamp(0.0, 1.0)))
            }
            Command::SetPfl { deck, on } => self.with_channel(deck, |c| c.pfl = on),
            Command::SetXfaderAssign { deck, assign } => {
                self.with_channel(deck, |c| c.assign = assign)
            }
            Command::SetCrossfader(v) => self.crossfader.set_target(v.clamp(-1.0, 1.0)),
            Command::SetCrossfaderCurve(c) => self.curve = c,
            Command::SetCueMix(v) => self.cue_mix.set_target(v.clamp(0.0, 1.0)),
            Command::SetCueVolume(v) => self.cue_volume.set_target(v.max(0.0)),
            Command::SetMasterVolume(v) => self.master_volume.set_target(v.max(0.0)),
            Command::SetPadsVolume(v) => self.pads_volume.set_target(v.max(0.0)),
            Command::SetMasterEq(preset) => self.master_eq.set_preset(&preset),
            Command::SetCueEq(preset) => self.cue_eq.set_preset(&preset),
            Command::SetQuantize(on) => self.quantize = on,
            Command::LoadPad {
                pad,
                audio,
                start,
                end,
            } => self.sampler.load(pad, audio, start, end, &mut gc),
            Command::LoadPadSamples { pad, samples } => {
                self.sampler.load_samples(pad, samples, &mut gc);
            }
            Command::ClearPad { pad } => self.sampler.clear(pad, &mut gc),
            Command::SetPadParams { pad, params } => self.sampler.set_params(pad, params),
            Command::PadOn { pad, velocity } => self.sampler.note_on(pad, velocity),
            Command::PadOff { pad } => self.sampler.note_off(pad),
            Command::NoteRepeat {
                pad,
                interval_beats,
                swing,
                velocity,
            } => {
                self.sampler
                    .set_repeat(pad, interval_beats, swing, velocity);
            }
            Command::SetBpm(v) => self.sampler.set_bpm(v),
            Command::StartRecording(tap) => {
                if let Some(old) = self.record.replace(tap) {
                    old.close();
                    gc(Garbage::RecordTap(old));
                }
            }
            Command::StopRecording => {
                if let Some(old) = self.record.take() {
                    old.close();
                    gc(Garbage::RecordTap(old));
                }
            }
        }
    }

    fn with_deck(&mut self, deck: DeckId, f: impl FnOnce(&mut Deck)) {
        if let Some(d) = self.decks.get_mut(deck) {
            f(d);
        }
    }

    fn with_channel(&mut self, deck: DeckId, f: impl FnOnce(&mut Channel)) {
        if let Some(c) = self.channels.get_mut(deck) {
            f(c);
        }
    }

    /// Raw tempo ratio (`master` effective BPM / `deck` original BPM), before octave folding.
    fn raw_sync_ratio(&self, deck: DeckId, master: DeckId) -> Option<f64> {
        let target = self.decks.get(master)?.effective_bpm()?;
        let own = self.decks.get(deck)?.original_bpm()?;
        Some(target / own)
    }

    fn sync(&mut self, deck: DeckId, master: DeckId, max_range: Option<f64>) {
        if deck == master {
            return;
        }
        let (Some(raw), Some(phase)) = (
            self.raw_sync_ratio(deck, master),
            self.decks.get(master).and_then(Deck::beat_phase),
        ) else {
            return;
        };
        // Out of range even after folding: refuse (the deck keeps its tempo and link state).
        let Some(ratio) = sync_tempo_ratio(raw, max_range) else {
            return;
        };
        if let Some(d) = self.decks.get_mut(deck) {
            d.follow_tempo(ratio);
            d.synced_to = Some(master);
            d.sync_fold = ratio / raw;
            d.sync_range = max_range;
            d.align_phase(phase);
        }
    }

    /// Synced decks follow tempo changes of their master every block, keeping the octave fold
    /// chosen at SYNC time and staying inside the allowed pitch range.
    fn follow_sync(&mut self) {
        for i in 0..self.decks.len() {
            if let Some(master) = self.decks.get(i).and_then(|d| d.synced_to)
                && let Some(raw) = self.raw_sync_ratio(i, master)
                && let Some(d) = self.decks.get_mut(i)
            {
                let mut ratio = raw * d.sync_fold;
                if let Some(range) = d.sync_range {
                    ratio = ratio.clamp(1.0 - range, 1.0 + range);
                }
                d.follow_tempo(ratio);
            }
        }
    }

    /// Renders one block. All slices must have the same length `<= max_block`
    /// (longer blocks are rendered in chunks). Outputs are overwritten.
    pub fn render(
        &mut self,
        master_l: &mut [f32],
        master_r: &mut [f32],
        cue_l: &mut [f32],
        cue_r: &mut [f32],
    ) {
        let started = Instant::now();
        let frames = master_l
            .len()
            .min(master_r.len())
            .min(cue_l.len())
            .min(cue_r.len());
        self.drain_commands();
        let mut offset = 0;
        while offset < frames {
            self.apply_playback_barrier();
            let mut len = (frames - offset).min(self.config.max_block);
            // Split at the next scheduled event so it lands on its exact frame.
            if let Some(at) = self.pending.first().and_then(|e| e.cue.at_frame) {
                let rel = at.saturating_sub(self.frame);
                if rel == 0 {
                    let event = self.pending.remove(0);
                    self.apply(event.cue.command);
                    continue;
                }
                len = len.min(usize::try_from(rel).unwrap_or(usize::MAX));
            }
            self.render_segment(
                &mut master_l[offset..offset + len],
                &mut master_r[offset..offset + len],
                &mut cue_l[offset..offset + len],
                &mut cue_r[offset..offset + len],
            );
            offset += len;
            self.frame += len as u64;
        }
        self.publish(frames, started);
    }

    fn render_segment(
        &mut self,
        master_l: &mut [f32],
        master_r: &mut [f32],
        cue_l: &mut [f32],
        cue_r: &mut [f32],
    ) {
        let n = master_l.len();
        master_l.fill(0.0);
        master_r.fill(0.0);
        cue_l.fill(0.0);
        cue_r.fill(0.0);
        self.follow_sync();

        // Crossfader gains for this segment (segments are ≤ one block; the smoother glides between them).
        let (xa, xb) = crossfader_gains(self.crossfader.current(), self.curve);
        let xfade = |assign: XfaderAssign| match assign {
            XfaderAssign::A => xa,
            XfaderAssign::B => xb,
            XfaderAssign::Thru => 1.0,
        };

        // Decks → channel strips → master / cue buses.
        for (deck, ch) in self.decks.iter_mut().zip(self.channels.iter_mut()) {
            if !deck.is_loaded() {
                ch.vu *= VU_DECAY;
                continue;
            }
            let (dl, dr) = (&mut self.deck_l[..n], &mut self.deck_r[..n]);
            deck.render(dl, dr);
            for (l, r) in dl.iter_mut().zip(dr.iter_mut()) {
                let t = ch.trim.next_value();
                *l *= t;
                *r *= t;
            }
            ch.eq.process(dl, dr);
            ch.filter.process(dl, dr);
            let mut peak = 0f32;
            for i in 0..n {
                let (l, r) = (dl[i], dr[i]);
                if ch.pfl {
                    cue_l[i] += l;
                    cue_r[i] += r;
                }
                let f = ch.fader.next_value();
                let x = xfade(ch.assign);
                let g = f * f * x; // squared fader: smoother low end, like club mixers
                master_l[i] += l * g;
                master_r[i] += r * g;
                peak = peak.max((l * g).abs()).max((r * g).abs());
            }
            ch.vu = peak.max(ch.vu * VU_DECAY);
        }
        // Advance the crossfader smoother once per sample regardless of loaded decks.
        for _ in 0..n {
            self.crossfader.next_value();
        }

        // Pads bus (and the preview bus, rendered by the same sampler).
        let (pl, pr) = (&mut self.pads_l[..n], &mut self.pads_r[..n]);
        let (vl, vr) = (&mut self.preview_l[..n], &mut self.preview_r[..n]);
        pl.fill(0.0);
        pr.fill(0.0);
        vl.fill(0.0);
        vr.fill(0.0);
        self.sampler.render(pl, pr, vl, vr);
        let mut pads_peak = 0f32;
        for i in 0..n {
            let v = self.pads_volume.next_value();
            master_l[i] += pl[i] * v;
            master_r[i] += pr[i] * v;
            pads_peak = pads_peak.max((pl[i] * v).abs()).max((pr[i] * v).abs());
        }
        self.vu_pads = pads_peak.max(self.vu_pads * VU_DECAY);
        // Preview: on air and in the headphones at unity whatever the cue mix
        // (cue·(1−m) + master·m keeps it once either way).
        for i in 0..n {
            master_l[i] += vl[i];
            master_r[i] += vr[i];
            cue_l[i] += vl[i];
            cue_r[i] += vr[i];
        }
        // Headphones: blend cue with master (pre master-EQ/volume, like a hardware mixer).
        for i in 0..n {
            let m = self.cue_mix.next_value();
            let vol = self.cue_volume.next_value();
            cue_l[i] = (cue_l[i] * (1.0 - m) + master_l[i] * m) * vol;
            cue_r[i] = (cue_r[i] * (1.0 - m) + master_r[i] * m) * vol;
        }
        self.cue_eq.process(cue_l, cue_r);
        // Headphones get a hard safety clamp instead of a limiter (cheap, never louder than 0 dBFS).
        let mut cue_peak = 0f32;
        for (l, r) in cue_l.iter_mut().zip(cue_r.iter_mut()) {
            *l = l.clamp(-1.0, 1.0);
            *r = r.clamp(-1.0, 1.0);
            cue_peak = cue_peak.max(l.abs()).max(r.abs());
        }
        self.vu_cue = cue_peak.max(self.vu_cue * VU_DECAY);

        // Master: listening EQ → volume → limiter.
        self.master_eq.process(master_l, master_r);
        for (l, r) in master_l.iter_mut().zip(master_r.iter_mut()) {
            let v = self.master_volume.next_value();
            *l *= v;
            *r *= v;
        }
        self.limiter.process(master_l, master_r);
        if let Some(tap) = self.record.as_mut() {
            tap.push(master_l, master_r);
        }
        let peak = master_l
            .iter()
            .chain(master_r.iter())
            .fold(0f32, |m, v| m.max(v.abs()));
        self.vu_master = peak.max(self.vu_master * VU_DECAY);
    }

    fn publish(&mut self, frames: usize, started: Instant) {
        let t = &self.telemetry;
        for ((deck, ch), dt) in self.decks.iter().zip(&self.channels).zip(&t.decks) {
            dt.loaded.store(deck.is_loaded(), Ordering::Relaxed);
            dt.playing.store(deck.playing, Ordering::Relaxed);
            dt.position_secs.store(deck.position_secs());
            dt.duration_secs.store(deck.duration_secs());
            dt.rate.store(deck.rate());
            dt.tempo.store(deck.tempo);
            dt.effective_bpm.store(deck.effective_bpm().unwrap_or(0.0));
            dt.keylock.store(deck.keylock, Ordering::Relaxed);
            let synced = deck
                .synced_to
                .and_then(|s| i8::try_from(s).ok())
                .unwrap_or(-1);
            dt.synced_to.store(synced, Ordering::Relaxed);
            match deck.loop_secs() {
                Some((s, e)) => {
                    dt.loop_start_secs.store(s);
                    dt.loop_end_secs.store(e);
                    dt.loop_active.store(true, Ordering::Relaxed);
                }
                None => dt.loop_active.store(false, Ordering::Relaxed),
            }
            for slot in 0..HOT_CUES {
                dt.hot_cues[slot].store(deck.hot_cue_secs(slot).unwrap_or(f64::NAN));
            }
            dt.vu.store(ch.vu);
            dt.ended.store(deck.ended, Ordering::Relaxed);
        }
        t.frame.store(self.frame, Ordering::Relaxed);
        t.master_vu.store(self.vu_master);
        t.cue_vu.store(self.vu_cue);
        t.pads_vu.store(self.vu_pads);
        t.active_voices.store(
            u32::try_from(self.sampler.active_voices()).unwrap_or(u32::MAX),
            Ordering::Relaxed,
        );
        t.preview_voices.store(
            u32::try_from(self.sampler.preview_voices()).unwrap_or(u32::MAX),
            Ordering::Relaxed,
        );
        t.limiter_gain.store(self.limiter.gain());
        if frames > 0 {
            #[expect(clippy::cast_precision_loss, reason = "block sizes are small")]
            let budget = frames as f64 / f64::from(self.config.sample_rate);
            #[expect(clippy::cast_possible_truncation, reason = "load ratio")]
            t.dsp_load
                .store((started.elapsed().as_secs_f64() / budget) as f32);
        }
    }
}

/// Builds the stretcher quality default for a config.
impl Default for EngineConfig {
    fn default() -> Self {
        Self {
            sample_rate: 48_000,
            max_block: 4_096,
            decks: 2,
            pads: 128,
            pad_voices: 128,
            command_capacity: 1_024,
            stretch_quality: StretchQuality::High,
        }
    }
}

/// Tempo ratio SYNC applies for a raw ratio `master BPM / own BPM`: folded by octaves (half or
/// double time) to the ratio closest to 1, i.e. into `[2/3, 4/3)`.
///
/// With `max_range` (fraction, e.g. `0.08` = ±8 %) returns `None` when even the folded ratio is
/// outside `1 ± max_range`, so a doubled BPM detection never drags a deck to +24 %. Also `None`
/// for a non-positive or non-finite ratio.
#[must_use]
pub fn sync_tempo_ratio(raw: f64, max_range: Option<f64>) -> Option<f64> {
    if !(raw.is_finite() && raw > 0.0) {
        return None;
    }
    let mut ratio = raw;
    while ratio >= 4.0 / 3.0 {
        ratio /= 2.0;
    }
    while ratio < 2.0 / 3.0 {
        ratio *= 2.0;
    }
    match max_range {
        Some(range) if (ratio - 1.0).abs() > range.max(0.0) + 1e-9 => None,
        _ => Some(ratio),
    }
}
