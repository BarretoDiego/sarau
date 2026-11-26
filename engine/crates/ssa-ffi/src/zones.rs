//! Multisampled instruments from the Acervo (`docs/instrument-zones.md` §2): zones resolved
//! from SFZ by the server, downloaded by the app, decoded here and mapped onto the
//! instrument pads in place of the synthesised voice.

use std::collections::HashMap;
use std::num::NonZeroUsize;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::thread;

use serde::Deserialize;
use serde_json::json;
use ssa_core::{
    Command, LoopMode, MAX_PAD_SAMPLES, PadMode, PadParams, PadSample, PadSamples, SampleLoop,
};
use ssa_dsp::AudioBuffer;
use ssa_media::{MediaError, StreamingDecoder};

use crate::engine::{Shared, lock};
use crate::error::{FfiError, FfiResult};
use crate::instruments::{
    self, DRUM_PIECES, DRUM_START, FIRST_MIDI, MELODIC_START, NOTES_PER_VOICE, REQUIRED_PADS,
};

/// Velocity used to choose between velocity layers (one layer per note).
const PICK_VELOCITY: u8 = 100;
/// Longest part of a melodic zone kept in memory; longer tails fade out here.
const MELODIC_ZONE_SECS: f64 = 15.0;
/// Longest part of a drum zone kept in memory.
const DRUM_ZONE_SECS: f64 = 8.0;
/// Fade applied where a zone is truncated.
const TRUNCATE_FADE_MS: f64 = 150.0;
/// Decoded audio all Acervo voices may hold together.
pub(crate) const MEMORY_BUDGET_BYTES: usize = 400 * 1024 * 1024;
/// Parallel decoders per load.
const MAX_DECODE_THREADS: usize = 4;
/// Bytes per decoded frame (planar stereo `f32`; mono is duplicated).
const BYTES_PER_FRAME: usize = 2 * std::mem::size_of::<f32>();

/// GM notes tried for each drum piece, in pad order (first note with a zone wins).
const DRUM_NOTES: [&[u8]; DRUM_PIECES] = [
    &[36],         // kick
    &[38],         // snare
    &[42],         // closed hat
    &[46],         // open hat
    &[41, 43],     // floor tom
    &[45, 48, 50], // rack tom
    &[39, 37],     // clap, else rim
    &[49, 57],     // crash
];

/// Instrument voice as written in JSON.
#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum InstrumentVoice {
    Piano,
    Nylon,
    Steel,
    Electric,
    Bass,
    Strings,
    Drums,
}

impl InstrumentVoice {
    pub(crate) const COUNT: usize = 7;

    pub(crate) fn index(self) -> usize {
        match self {
            Self::Piano => 0,
            Self::Nylon => 1,
            Self::Steel => 2,
            Self::Electric => 3,
            Self::Bass => 4,
            Self::Strings => 5,
            Self::Drums => 6,
        }
    }

    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Piano => "piano",
            Self::Nylon => "nylon",
            Self::Steel => "steel",
            Self::Electric => "electric",
            Self::Bass => "bass",
            Self::Strings => "strings",
            Self::Drums => "drums",
        }
    }

    /// Melodic voice index (same order as the synthesised bank), `None` for drums.
    fn melodic(self) -> Option<usize> {
        (self != Self::Drums).then(|| self.index())
    }

    /// Gate release of sampled notes: long enough for a natural damper/finger release.
    fn release_ms(self) -> f32 {
        match self {
            Self::Piano | Self::Steel | Self::Electric => 300.0,
            Self::Nylon => 280.0,
            Self::Bass => 250.0,
            Self::Strings => 400.0,
            Self::Drums => 40.0,
        }
    }

    fn max_zone_secs(self) -> f64 {
        if self == Self::Drums {
            DRUM_ZONE_SECS
        } else {
            MELODIC_ZONE_SECS
        }
    }

    /// Instrument pads this voice owns.
    fn pads(self) -> std::ops::Range<usize> {
        match self.melodic() {
            Some(v) => {
                let first = MELODIC_START + v * NOTES_PER_VOICE;
                first..first + NOTES_PER_VOICE
            }
            None => DRUM_START..DRUM_START + DRUM_PIECES,
        }
    }
}

/// SFZ `loop_mode` as the server sends it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum ZoneLoopMode {
    #[default]
    NoLoop,
    OneShot,
    Continuous,
    Sustain,
}

/// One validated zone (see `JsonZone` in `command.rs`).
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Zone {
    pub(crate) path: PathBuf,
    pub(crate) lokey: u8,
    pub(crate) hikey: u8,
    pub(crate) root_key: u8,
    pub(crate) lovel: u8,
    pub(crate) hivel: u8,
    pub(crate) tune_cents: f32,
    pub(crate) gain_db: f32,
    /// Drum piece index (`0..DRUM_PIECES`), `Some(None)` for a named piece the app has no
    /// pad for (`ride`, `other`), `None` when the server sent no piece.
    pub(crate) piece: Option<Option<usize>>,
    pub(crate) loop_mode: ZoneLoopMode,
    /// `[start, end)` in sample frames, when both are given and ordered.
    pub(crate) loop_frames: Option<(usize, usize)>,
    pub(crate) seq_position: u32,
    pub(crate) seq_length: u32,
    pub(crate) rand_lo: f32,
    pub(crate) rand_hi: f32,
}

impl Zone {
    /// A zone covering `lokey..=hikey`, every velocity, no loop, no round-robin.
    #[cfg(test)]
    pub(crate) fn basic(path: &str, lokey: u8, hikey: u8, root_key: u8) -> Self {
        Self {
            path: PathBuf::from(path),
            lokey,
            hikey,
            root_key,
            lovel: 1,
            hivel: 127,
            tune_cents: 0.0,
            gain_db: 0.0,
            piece: None,
            loop_mode: ZoneLoopMode::NoLoop,
            loop_frames: None,
            seq_position: 1,
            seq_length: 1,
            rand_lo: 0.0,
            rand_hi: 1.0,
        }
    }

    fn covers(&self, note: u8) -> bool {
        (self.lokey..=self.hikey).contains(&note)
    }

    fn has_pick_velocity(&self) -> bool {
        (self.lovel..=self.hivel).contains(&PICK_VELOCITY)
    }

    /// Larger is better: holds velocity 100, then the highest `hivel`.
    fn layer_rank(&self) -> (bool, u8) {
        (self.has_pick_velocity(), self.hivel)
    }

    fn same_slot(&self, other: &Self) -> bool {
        (self.lokey, self.hikey, self.lovel, self.hivel, self.piece)
            == (
                other.lokey,
                other.hikey,
                other.lovel,
                other.hivel,
                other.piece,
            )
    }

    /// The sustain loop the sampler should run, if any.
    pub(crate) fn sample_loop(&self) -> Option<SampleLoop> {
        let mode = match self.loop_mode {
            ZoneLoopMode::Continuous => LoopMode::Continuous,
            ZoneLoopMode::Sustain => LoopMode::Sustain,
            ZoneLoopMode::NoLoop | ZoneLoopMode::OneShot => return None,
        };
        let (start, end) = self.loop_frames?;
        (end > start + MIN_LOOP_FRAMES).then_some(SampleLoop { mode, start, end })
    }
}

/// Shortest loop kept (shorter ones are treated as no loop).
const MIN_LOOP_FRAMES: usize = 32;

/// One alternative a pad rotates through.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct AltPlan {
    pub(crate) zone: usize,
    pub(crate) pitch_semitones: f32,
    pub(crate) gain: f32,
}

/// What a load puts on one pad.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct PadPlan {
    pub(crate) pad: usize,
    /// Round-robin alternatives in play order (1..=`MAX_PAD_SAMPLES`).
    pub(crate) alts: Vec<AltPlan>,
    pub(crate) params: PadParams,
}

/// Pads a load replaces, plus the drum pieces that keep (or get back) the synth sound.
#[derive(Debug, Default, Clone, PartialEq)]
pub(crate) struct Plan {
    pub(crate) pads: Vec<PadPlan>,
    pub(crate) synth_drums: Vec<usize>,
}

/// Best of `candidates`: holds velocity 100 with the highest `hivel` (ties: first listed).
fn best_layer(zones: &[Zone], candidates: impl Iterator<Item = usize>) -> Option<usize> {
    candidates.max_by(|&ia, &ib| {
        zones[ia]
            .layer_rank()
            .cmp(&zones[ib].layer_rank())
            .then(ib.cmp(&ia))
    })
}

/// Zone covering `note` (among zones accepted by `filter`).
fn covering(zones: &[Zone], note: u8, filter: impl Fn(&Zone) -> bool) -> Option<usize> {
    best_layer(
        zones,
        (0..zones.len()).filter(|&i| zones[i].covers(note) && filter(&zones[i])),
    )
}

/// Zone whose root is nearest to `note` (ties: velocity layer rank, then first listed).
fn nearest_root(zones: &[Zone], note: u8) -> Option<usize> {
    zones
        .iter()
        .enumerate()
        .min_by(|(ia, a), (ib, b)| {
            a.root_key
                .abs_diff(note)
                .cmp(&b.root_key.abs_diff(note))
                .then(b.layer_rank().cmp(&a.layer_rank()))
                .then(ia.cmp(ib))
        })
        .map(|(i, _)| i)
}

/// Round-robin set of `chosen`: zones in the same key/velocity slot that rotate
/// (`seqLength > 1` or different `rand` ranges), in `seqPosition`/`randLo` order, capped.
fn alternatives(zones: &[Zone], chosen: usize) -> Vec<usize> {
    let c = &zones[chosen];
    let mut same: Vec<usize> = (0..zones.len())
        .filter(|&i| zones[i].same_slot(c))
        .collect();
    let rotates = same.iter().any(|&i| zones[i].seq_length > 1)
        || same
            .iter()
            .any(|&i| (zones[i].rand_lo, zones[i].rand_hi) != (c.rand_lo, c.rand_hi));
    if !rotates {
        return vec![chosen];
    }
    same.sort_by(|&a, &b| {
        let (za, zb) = (&zones[a], &zones[b]);
        za.seq_position
            .cmp(&zb.seq_position)
            .then(za.rand_lo.total_cmp(&zb.rand_lo))
            .then(a.cmp(&b))
    });
    same.truncate(MAX_PAD_SAMPLES);
    same
}

fn alt_plans(zones: &[Zone], chosen: usize, note: Option<u8>) -> Vec<AltPlan> {
    alternatives(zones, chosen)
        .into_iter()
        .map(|zone| {
            let z = &zones[zone];
            let shift = note.map_or(0.0, |n| f32::from(n) - f32::from(z.root_key));
            AltPlan {
                zone,
                pitch_semitones: shift + z.tune_cents / 100.0,
                gain: ssa_dsp::db_to_gain(z.gain_db),
            }
        })
        .collect()
}

/// Maps zones onto the voice's pads, exactly as `docs/instrument-zones.md` §2 states.
pub(crate) fn plan(voice: InstrumentVoice, zones: &[Zone]) -> Plan {
    let mut plan = Plan::default();
    if voice.melodic().is_some() {
        for (offset, pad) in voice.pads().enumerate() {
            let note = u8::try_from(FIRST_MIDI + i32::try_from(offset).unwrap_or(0)).unwrap_or(0);
            let Some(zone) = covering(zones, note, |_| true).or_else(|| nearest_root(zones, note))
            else {
                continue;
            };
            let alts = alt_plans(zones, zone, Some(note));
            // SFZ one_shot: the note plays out whatever the key does.
            let one_shot = alts
                .iter()
                .all(|a| zones[a.zone].loop_mode == ZoneLoopMode::OneShot);
            plan.pads.push(PadPlan {
                pad,
                alts,
                params: PadParams {
                    mode: if one_shot {
                        PadMode::OneShot
                    } else {
                        PadMode::Gate
                    },
                    attack_ms: 1.0,
                    release_ms: voice.release_ms(),
                    ..PadParams::default()
                },
            });
        }
        return plan;
    }
    for (piece, notes) in DRUM_NOTES.iter().enumerate() {
        // The server's `piece` first; GM notes only for zones without one.
        let by_piece = best_layer(
            zones,
            (0..zones.len()).filter(|&i| zones[i].piece == Some(Some(piece))),
        )
        .map(|zone| (None, zone));
        let found = by_piece.or_else(|| {
            notes.iter().find_map(|&note| {
                covering(zones, note, |z| z.piece.is_none()).map(|zone| (Some(note), zone))
            })
        });
        match found {
            Some((note, zone)) => plan.pads.push(PadPlan {
                pad: DRUM_START + piece,
                alts: alt_plans(zones, zone, note),
                params: PadParams {
                    gain: 1.0,
                    pitch_semitones: 0.0,
                    mode: PadMode::OneShot,
                    attack_ms: 0.2,
                    ..instruments::drum_params(piece)
                },
            }),
            None => plan.synth_drums.push(piece),
        }
    }
    plan
}

// ----- decoding ----------------------------------------------------------------------

#[expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "non-negative, clamped to an hour of audio"
)]
fn secs_to_frames(secs: f64, sample_rate: u32) -> usize {
    (secs.clamp(0.0, 3_600.0) * f64::from(sample_rate)).round() as usize
}

/// Frames kept of a file: `max_secs`, but when `keep` frames must stay intact (a loop end),
/// at least `keep` plus the truncation fade, so the fade never reaches into the loop.
fn frame_limit(sample_rate: u32, max_secs: f64, keep: usize) -> usize {
    let limit = secs_to_frames(max_secs, sample_rate);
    if keep == 0 {
        return limit.max(1);
    }
    let fade = secs_to_frames(TRUNCATE_FADE_MS / 1_000.0, sample_rate);
    limit.max(keep.saturating_add(fade)).max(1)
}

/// Decoded size estimate of `path` limited to `max_secs` but keeping `min_frames` intact (from
/// the container header).
pub(crate) fn estimate_bytes(
    path: &Path,
    max_secs: f64,
    min_frames: usize,
) -> Result<usize, MediaError> {
    let decoder = StreamingDecoder::open(path)?;
    let limit = frame_limit(decoder.sample_rate(), max_secs, min_frames);
    let frames = decoder
        .total_frames()
        .and_then(|n| usize::try_from(n).ok())
        .map_or(limit, |n| n.min(limit));
    Ok(frames * BYTES_PER_FRAME)
}

/// Decodes `[start_secs, start_secs + max_secs)` of a file without decoding what follows. The
/// first `min_frames` (a loop end) are kept intact: the cut then lands after them plus the fade.
/// A cut end fades out over [`TRUNCATE_FADE_MS`], never before `min_frames`; a late start fades
/// in over 3 ms.
pub(crate) fn decode_limited(
    path: &Path,
    start_secs: f64,
    max_secs: f64,
    min_frames: usize,
) -> Result<AudioBuffer, MediaError> {
    let mut decoder = StreamingDecoder::open(path)?;
    let sr = decoder.sample_rate();
    let mut skip = secs_to_frames(start_secs, sr);
    let limit = frame_limit(sr, max_secs, min_frames);
    let mut left = Vec::with_capacity(limit.min(sr as usize * 20));
    let mut right = Vec::with_capacity(left.capacity());
    let mut truncated = false;
    while let Some(chunk) = decoder.next_chunk() {
        let (l, r) = chunk?;
        let from = skip.min(l.len());
        skip -= from;
        let take = (l.len() - from).min(limit - left.len());
        left.extend_from_slice(&l[from..from + take]);
        right.extend_from_slice(&r[from..from + take]);
        if left.len() >= limit {
            truncated = true;
            break;
        }
    }
    if truncated {
        // Only the frames after the kept part (the loop) may fade.
        let room = left.len().saturating_sub(min_frames);
        fade(
            &mut left,
            &mut right,
            secs_to_frames(TRUNCATE_FADE_MS / 1_000.0, sr).min(room),
            true,
        );
    }
    if start_secs > 0.0 {
        fade(&mut left, &mut right, secs_to_frames(0.003, sr), false);
    }
    Ok(AudioBuffer::from_stereo(sr, left, right))
}

/// Linear fade over `frames` at the end (`out`) or the start of the buffer.
fn fade(left: &mut [f32], right: &mut [f32], frames: usize, out: bool) {
    let n = left.len().min(frames);
    if n == 0 {
        return;
    }
    let len = left.len();
    for i in 0..n {
        #[expect(clippy::cast_precision_loss, reason = "fade lengths are small")]
        let g = i as f32 / n as f32;
        let k = if out { len - 1 - i } else { i };
        left[k] *= g;
        right[k] *= g;
    }
}

/// Why a zone load stopped before installing.
enum Stop {
    Superseded,
    Failed(String),
}

fn file_label(path: &Path) -> String {
    path.file_name().map_or_else(
        || path.display().to_string(),
        |n| n.to_string_lossy().into_owned(),
    )
}

fn mib(bytes: usize) -> usize {
    bytes.div_ceil(1024 * 1024)
}

type Decoded = Result<Arc<AudioBuffer>, String>;

/// Decodes `paths` with a few threads, giving up as soon as the load is superseded, a file
/// fails, or the running total crosses `budget`.
fn decode_files(
    paths: &[(PathBuf, usize)],
    max_secs: f64,
    budget: usize,
    current: &(dyn Fn() -> bool + Sync),
) -> Result<Vec<Arc<AudioBuffer>>, Stop> {
    let workers = thread::available_parallelism()
        .map_or(2, NonZeroUsize::get)
        .clamp(1, MAX_DECODE_THREADS)
        .min(paths.len());
    let next = AtomicUsize::new(0);
    let total = AtomicUsize::new(0);
    let abort = AtomicBool::new(false);
    let results: Mutex<Vec<Option<Decoded>>> = Mutex::new((0..paths.len()).map(|_| None).collect());
    thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| {
                while !abort.load(Ordering::Acquire) && current() {
                    let i = next.fetch_add(1, Ordering::AcqRel);
                    let Some((path, min_frames)) = paths.get(i) else {
                        break;
                    };
                    let decoded = decode_limited(path, 0.0, max_secs, *min_frames)
                        .map_err(|e| format!("{}: {e}", file_label(path)))
                        .and_then(|b| {
                            let bytes = b.frames() * BYTES_PER_FRAME;
                            if total.fetch_add(bytes, Ordering::AcqRel) + bytes > budget {
                                Err(format!(
                                    "the instrument would need more than {} MB of decoded audio",
                                    mib(budget)
                                ))
                            } else {
                                Ok(Arc::new(b))
                            }
                        });
                    if decoded.is_err() {
                        abort.store(true, Ordering::Release);
                    }
                    if let Some(slot) = lock(&results).get_mut(i) {
                        *slot = Some(decoded);
                    }
                }
            });
        }
    });
    if !current() {
        return Err(Stop::Superseded);
    }
    let results = results
        .into_inner()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let mut buffers = Vec::with_capacity(results.len());
    let mut first_error = None;
    for r in results {
        match r {
            Some(Ok(b)) => buffers.push(b),
            Some(Err(e)) => {
                first_error.get_or_insert(e);
            }
            None => {}
        }
    }
    match first_error {
        Some(e) => Err(Stop::Failed(e)),
        None if buffers.len() == paths.len() => Ok(buffers),
        None => Err(Stop::Superseded),
    }
}

// ----- jobs --------------------------------------------------------------------------

/// Which instrument pads hold Acervo samples, and how much each voice holds.
#[derive(Debug)]
pub(crate) struct VoiceTable {
    overridden: Vec<bool>,
    bytes: [usize; InstrumentVoice::COUNT],
}

impl Default for VoiceTable {
    fn default() -> Self {
        Self {
            overridden: vec![false; REQUIRED_PADS - DRUM_START],
            bytes: [0; InstrumentVoice::COUNT],
        }
    }
}

impl VoiceTable {
    /// The pad plays Acervo samples (the synthesised kit must not overwrite it).
    pub(crate) fn is_overridden(&self, pad: usize) -> bool {
        pad.checked_sub(DRUM_START)
            .and_then(|i| self.overridden.get(i))
            .copied()
            .unwrap_or(false)
    }

    fn set_overridden(&mut self, pad: usize, on: bool) {
        if let Some(slot) = pad
            .checked_sub(DRUM_START)
            .and_then(|i| self.overridden.get_mut(i))
        {
            *slot = on;
        }
    }

    fn bytes_of_others(&self, voice: InstrumentVoice) -> usize {
        self.bytes
            .iter()
            .enumerate()
            .filter(|&(i, _)| i != voice.index())
            .map(|(_, b)| *b)
            .sum()
    }
}

fn require_instrument_pads(shared: &Shared) -> FfiResult<()> {
    if shared.limits.pads < REQUIRED_PADS {
        return Err(FfiError::invalid(format!(
            "instrument voices need at least {REQUIRED_PADS} sampler slots",
        )));
    }
    Ok(())
}

impl Shared {
    fn is_voice_current(&self, voice: InstrumentVoice, generation: u64) -> bool {
        self.voice_generation[voice.index()].load(Ordering::Acquire) == generation
    }

    fn spawn_voice_job(
        this: &Arc<Self>,
        voice: InstrumentVoice,
        name: &str,
        run: impl FnOnce(&Self, i32, u64) + Send + 'static,
    ) -> FfiResult<i32> {
        require_instrument_pads(this)?;
        let job = this.next_job();
        let generation = this.voice_generation[voice.index()].fetch_add(1, Ordering::AcqRel) + 1;
        let shared = Arc::clone(this);
        thread::Builder::new()
            .name(name.into())
            .spawn(move || {
                let s = Arc::clone(&shared);
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
                    run(&s, job, generation);
                }));
                if result.is_err() {
                    shared.voice_failed(job, voice, "panic while loading the instrument");
                }
            })
            .map_err(|e| {
                FfiError::new(
                    crate::error::SSA_ERR_MEDIA,
                    format!("cannot spawn loader: {e}"),
                )
            })?;
        Ok(job)
    }

    fn voice_failed(&self, job: i32, voice: InstrumentVoice, message: &str) {
        self.push_event(&json!({
            "type": "instrumentVoiceFailed", "job": job, "voice": voice.name(), "message": message,
        }));
    }

    fn voice_superseded(&self, job: i32, voice: InstrumentVoice) {
        self.push_event(&json!({
            "type": "loadSuperseded", "job": job, "target": "instrument", "voice": voice.name(),
        }));
    }

    /// `loadInstrumentZones`: decodes on a worker, then swaps the voice's pads in one go.
    pub(crate) fn load_instrument_zones(
        this: &Arc<Self>,
        voice: InstrumentVoice,
        zones: Vec<Zone>,
    ) -> FfiResult<i32> {
        Self::spawn_voice_job(
            this,
            voice,
            "ssa-load-instrument",
            move |s, job, generation| {
                s.run_zone_load(job, voice, &zones, generation);
            },
        )
    }

    /// `resetInstrumentVoice`: puts the synthesised pads of the voice back.
    pub(crate) fn reset_instrument_voice(
        this: &Arc<Self>,
        voice: InstrumentVoice,
    ) -> FfiResult<i32> {
        Self::spawn_voice_job(
            this,
            voice,
            "ssa-reset-instrument",
            move |s, job, generation| {
                s.run_voice_reset(job, voice, generation);
            },
        )
    }

    fn cached_zone(&self, path: &Path) -> Option<Arc<AudioBuffer>> {
        lock(&self.zone_cache).get(path).and_then(Weak::upgrade)
    }

    fn cache_zone(&self, path: &Path, buffer: &Arc<AudioBuffer>) {
        let mut cache = lock(&self.zone_cache);
        cache.retain(|_, w| w.strong_count() > 0);
        cache.insert(path.to_path_buf(), Arc::downgrade(buffer));
    }

    /// Decodes every distinct file the plan uses (once, shared by `Arc`), within the budget.
    fn zone_buffers(
        &self,
        voice: InstrumentVoice,
        files: &[(PathBuf, usize)],
        generation: u64,
    ) -> Result<(Vec<Arc<AudioBuffer>>, usize), Stop> {
        let max_secs = voice.max_zone_secs();
        let others = lock(&self.voices).bytes_of_others(voice);
        let budget = MEMORY_BUDGET_BYTES.saturating_sub(others);
        let mut buffers: Vec<Option<Arc<AudioBuffer>>> = files
            .iter()
            .map(|(p, min)| self.cached_zone(p).filter(|b| b.frames() >= *min))
            .collect();
        let missing: Vec<(PathBuf, usize)> = files
            .iter()
            .zip(&buffers)
            .filter(|(_, b)| b.is_none())
            .map(|(p, _)| p.clone())
            .collect();
        let cached_bytes: usize = buffers
            .iter()
            .flatten()
            .map(|b| b.frames() * BYTES_PER_FRAME)
            .sum();
        let mut estimate = cached_bytes;
        for (path, min_frames) in &missing {
            estimate += estimate_bytes(path, max_secs, *min_frames)
                .map_err(|e| Stop::Failed(format!("{}: {e}", file_label(path))))?;
        }
        if estimate > budget {
            return Err(Stop::Failed(format!(
                "the instrument needs about {} MB of decoded audio; {} MB are available \
                 (budget {} MB, other voices hold {} MB)",
                mib(estimate),
                mib(budget),
                mib(MEMORY_BUDGET_BYTES),
                mib(others)
            )));
        }
        let decoded = decode_files(
            &missing,
            max_secs,
            budget.saturating_sub(cached_bytes),
            &|| self.is_voice_current(voice, generation),
        )?;
        let mut decoded = decoded.into_iter();
        for ((path, _), slot) in files.iter().zip(buffers.iter_mut()) {
            if slot.is_none() {
                let buffer = decoded.next().ok_or(Stop::Superseded)?;
                self.cache_zone(path, &buffer);
                *slot = Some(buffer);
            }
        }
        let buffers: Vec<Arc<AudioBuffer>> = buffers.into_iter().flatten().collect();
        let bytes = buffers.iter().map(|b| b.frames() * BYTES_PER_FRAME).sum();
        Ok((buffers, bytes))
    }

    #[expect(
        clippy::result_large_err,
        reason = "the rejected command is handed back for retry, control thread only"
    )]
    fn run_zone_load(&self, job: i32, voice: InstrumentVoice, zones: &[Zone], generation: u64) {
        let plan = plan(voice, zones);
        // Distinct files, each with the frames its loops need kept.
        let mut files: Vec<(PathBuf, usize)> = Vec::new();
        let mut file_of_zone: HashMap<usize, usize> = HashMap::new();
        for alt in plan.pads.iter().flat_map(|p| &p.alts) {
            if file_of_zone.contains_key(&alt.zone) {
                continue;
            }
            let z = &zones[alt.zone];
            let loop_end = z.sample_loop().map_or(0, |l| l.end);
            let index = match files.iter().position(|(f, _)| *f == z.path) {
                Some(i) => {
                    files[i].1 = files[i].1.max(loop_end);
                    i
                }
                None => {
                    files.push((z.path.clone(), loop_end));
                    files.len() - 1
                }
            };
            file_of_zone.insert(alt.zone, index);
        }
        let (buffers, bytes) = match self.zone_buffers(voice, &files, generation) {
            Ok(b) => b,
            Err(Stop::Superseded) => return self.voice_superseded(job, voice),
            Err(Stop::Failed(message)) => return self.voice_failed(job, voice, &message),
        };
        let mut table = lock(&self.voices);
        if !self.is_voice_current(voice, generation) {
            drop(table);
            return self.voice_superseded(job, voice);
        }
        for p in &plan.pads {
            let mut samples = Box::new(PadSamples::default());
            for (dst, alt) in samples.samples.iter_mut().zip(&p.alts) {
                let Some(audio) = file_of_zone.get(&alt.zone).and_then(|&i| buffers.get(i)) else {
                    continue;
                };
                *dst = Some(PadSample {
                    sample_loop: zones[alt.zone].sample_loop(),
                    pitch_semitones: alt.pitch_semitones,
                    gain: alt.gain,
                    ..PadSample::whole(Arc::clone(audio))
                });
            }
            let (pad, params) = (p.pad, p.params);
            if !self.send_retrying(|h| h.send(Command::LoadPadSamples { pad, samples }))
                || !self.send_retrying(|h| h.send(Command::SetPadParams { pad, params }))
            {
                drop(table);
                return self.voice_failed(
                    job,
                    voice,
                    "command queue full (is the output running?)",
                );
            }
            table.set_overridden(pad, true);
        }
        for &piece in &plan.synth_drums {
            let pad = DRUM_START + piece;
            if !table.is_overridden(pad) {
                continue;
            }
            if let Some(synth) = instruments::synth_drum_pad(piece) {
                if !self.send_synth(synth) {
                    drop(table);
                    return self.voice_failed(
                        job,
                        voice,
                        "command queue full (is the output running?)",
                    );
                }
                table.set_overridden(pad, false);
            }
        }
        table.bytes[voice.index()] = bytes;
        drop(table);
        self.push_event(&json!({
            "type": "instrumentVoiceReady",
            "job": job,
            "voice": voice.name(),
            "zones": file_of_zone.len(),
            "roundRobin": plan.pads.iter().map(|p| p.alts.len()).max().unwrap_or(0),
            "pads": plan.pads.len(),
            "files": files.len(),
            "bytes": bytes,
        }));
    }

    /// Loads one synthesised pad (audio + params).
    #[expect(
        clippy::result_large_err,
        reason = "the rejected command is handed back for retry, control thread only"
    )]
    pub(crate) fn send_synth(&self, slot: instruments::InstrumentPad) -> bool {
        let pad = slot.id;
        let end = slot.audio.frames();
        let params = slot.params;
        let audio = slot.audio;
        self.send_retrying(|h| {
            h.send(Command::LoadPad {
                pad,
                audio,
                start: 0,
                end,
            })
        }) && self.send_retrying(|h| h.send(Command::SetPadParams { pad, params }))
    }

    fn run_voice_reset(&self, job: i32, voice: InstrumentVoice, generation: u64) {
        let synth = match voice.melodic() {
            Some(v) => instruments::synth_voice_pads(v),
            None => (0..DRUM_PIECES)
                .filter_map(instruments::synth_drum_pad)
                .collect(),
        };
        let mut table = lock(&self.voices);
        if !self.is_voice_current(voice, generation) {
            drop(table);
            return self.voice_superseded(job, voice);
        }
        for slot in synth {
            let pad = slot.id;
            if !self.send_synth(slot) {
                drop(table);
                return self.voice_failed(
                    job,
                    voice,
                    "command queue full (is the output running?)",
                );
            }
            table.set_overridden(pad, false);
        }
        table.bytes[voice.index()] = 0;
        drop(table);
        self.push_event(
            &json!({"type": "instrumentVoiceReset", "job": job, "voice": voice.name()}),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn zone(lokey: u8, hikey: u8, root_key: u8, lovel: u8, hivel: u8) -> Zone {
        Zone {
            lovel,
            hivel,
            ..Zone::basic(&format!("{root_key}-{hivel}.wav"), lokey, hikey, root_key)
        }
    }

    fn pad_of(plan: &Plan, pad: usize) -> PadPlan {
        plan.pads
            .iter()
            .find(|p| p.pad == pad)
            .cloned()
            .unwrap_or_else(|| panic!("pad {pad}"))
    }

    fn zones_of(p: &PadPlan) -> Vec<usize> {
        p.alts.iter().map(|a| a.zone).collect()
    }

    #[test]
    fn melodic_plan_picks_velocity_layer_holding_one_hundred() {
        let zones = [
            zone(58, 62, 60, 1, 64),
            zone(58, 62, 60, 65, 127),
            zone(58, 62, 60, 101, 110),
        ];
        let plan = plan(InstrumentVoice::Piano, &zones);
        assert_eq!(zones_of(&pad_of(&plan, MELODIC_START + 60 - 36)), [1]);
    }

    #[test]
    fn melodic_plan_shifts_by_root_and_tune() {
        let mut z = zone(36, 83, 60, 1, 127);
        z.tune_cents = 25.0;
        z.gain_db = -6.0;
        let plan = plan(InstrumentVoice::Strings, &[z]);
        let p = pad_of(&plan, MELODIC_START + 5 * NOTES_PER_VOICE + (64 - 36));
        assert!((p.alts[0].pitch_semitones - 4.25).abs() < 1e-6);
        assert!((p.alts[0].gain - ssa_dsp::db_to_gain(-6.0)).abs() < 1e-6);
        assert_eq!(p.params.mode, PadMode::Gate);
        assert_eq!(plan.pads.len(), NOTES_PER_VOICE);
    }

    #[test]
    fn uncovered_note_uses_nearest_root() {
        let zones = [zone(48, 50, 49, 1, 127), zone(70, 72, 71, 1, 127)];
        let plan = plan(InstrumentVoice::Piano, &zones);
        assert_eq!(zones_of(&pad_of(&plan, MELODIC_START)), [0]);
        let p = pad_of(&plan, MELODIC_START + 83 - 36);
        assert_eq!(zones_of(&p), [1]);
        assert!((p.alts[0].pitch_semitones - 12.0).abs() < 1e-6);
    }

    #[test]
    fn drum_plan_follows_gm_order_and_keeps_missing_pieces() {
        let zones = [
            zone(36, 36, 36, 1, 127),
            zone(37, 37, 37, 1, 127),
            zone(43, 43, 43, 1, 127),
        ];
        let plan = plan(InstrumentVoice::Drums, &zones);
        assert_eq!(zones_of(&pad_of(&plan, DRUM_START)), [0]);
        assert_eq!(zones_of(&pad_of(&plan, DRUM_START + 4)), [2]);
        assert_eq!(zones_of(&pad_of(&plan, DRUM_START + 6)), [1]);
        assert_eq!(plan.synth_drums, vec![1, 2, 3, 5, 7]);
        assert_eq!(pad_of(&plan, DRUM_START + 6).params.mode, PadMode::OneShot);
    }

    #[test]
    fn drum_piece_wins_over_gm_notes() {
        // MuldjordKit-like: kick on 48, snare on 50, and a GM-looking zone labelled `ride`.
        let mut kick = zone(48, 49, 48, 1, 127);
        kick.piece = Some(Some(0));
        let mut snare = zone(50, 51, 50, 1, 127);
        snare.piece = Some(Some(1));
        let mut ride = zone(36, 36, 36, 1, 127);
        ride.piece = Some(None);
        let plan = plan(InstrumentVoice::Drums, &[ride, kick, snare]);
        let k = pad_of(&plan, DRUM_START);
        assert_eq!(zones_of(&k), [1]);
        // A piece zone plays at its root.
        assert!(k.alts[0].pitch_semitones.abs() < 1e-6);
        assert_eq!(zones_of(&pad_of(&plan, DRUM_START + 1)), [2]);
        // 50 is the GM rack tom note, but that zone is the snare: no rack tom.
        assert!(plan.synth_drums.contains(&5));
    }

    #[test]
    fn round_robin_orders_by_seq_position_and_caps() {
        let rr = |pos: u32, path: &str| Zone {
            seq_position: pos,
            seq_length: 5,
            piece: Some(Some(1)),
            ..Zone::basic(path, 38, 38, 38)
        };
        let zones = [rr(3, "c"), rr(1, "a"), rr(2, "b"), rr(5, "e"), rr(4, "d")];
        let plan = plan(InstrumentVoice::Drums, &zones);
        assert_eq!(zones_of(&pad_of(&plan, DRUM_START + 1)), [1, 2, 0, 4]);
        // Same slot, no seqLength, different rand ranges: also alternatives.
        let r = |lo: f32, hi: f32| Zone {
            rand_lo: lo,
            rand_hi: hi,
            ..Zone::basic("x", 60, 60, 60)
        };
        let plan = super::plan(InstrumentVoice::Piano, &[r(0.5, 1.0), r(0.0, 0.5)]);
        assert_eq!(zones_of(&pad_of(&plan, MELODIC_START + 24)), [1, 0]);
        // Identical slot without any rotation hint: one sample only.
        let plan = super::plan(
            InstrumentVoice::Piano,
            &[Zone::basic("a", 60, 60, 60), Zone::basic("b", 60, 60, 60)],
        );
        assert_eq!(zones_of(&pad_of(&plan, MELODIC_START + 24)), [0]);
    }

    // ----- shared fixtures (`tests/fixtures/zone-selection`, also read by the app) -----

    fn fixture_dir() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/zone-selection")
    }

    fn fixture(name: &str) -> serde_json::Value {
        let text = std::fs::read_to_string(fixture_dir().join(name))
            .unwrap_or_else(|e| panic!("{name}: {e}"));
        serde_json::from_str(&text).unwrap_or_else(|e| panic!("{name}: {e}"))
    }

    fn fixture_voice(v: &serde_json::Value) -> InstrumentVoice {
        serde_json::from_value(v["voice"].clone()).unwrap_or_else(|e| panic!("voice: {e}"))
    }

    /// Fixture zone → engine zone, with the same defaults as `JsonZone` in `command.rs`.
    fn fixture_zone(z: &serde_json::Value) -> Zone {
        let byte = |k: &str, d: u8| {
            z[k].as_u64()
                .map_or(d, |v| u8::try_from(v).unwrap_or_else(|_| panic!("{k}")))
        };
        let float = |k: &str, d: f32| {
            #[expect(clippy::cast_possible_truncation, reason = "test fixture values")]
            z[k].as_f64().map_or(d, |v| v as f32)
        };
        let seq = |k: &str| {
            z[k].as_u64()
                .and_then(|v| u32::try_from(v).ok())
                .unwrap_or(1)
                .max(1)
        };
        let piece = z["piece"].as_str().map(|p| {
            [
                "kick",
                "snare",
                "closedHat",
                "openHat",
                "floorTom",
                "rackTom",
                "clap",
                "crash",
            ]
            .iter()
            .position(|n| *n == p)
        });
        Zone {
            path: PathBuf::from(z["id"].as_str().unwrap_or("?")),
            lokey: byte("lokey", 0),
            hikey: byte("hikey", 127),
            root_key: byte("rootKey", 60),
            lovel: byte("lovel", 1),
            hivel: byte("hivel", 127),
            tune_cents: float("tuneCents", 0.0),
            gain_db: float("gainDb", 0.0),
            piece,
            seq_position: seq("seqPosition"),
            seq_length: seq("seqLength"),
            rand_lo: float("randLo", 0.0),
            rand_hi: float("randHi", 1.0),
            ..Zone::basic("", 0, 0, 0)
        }
    }

    fn ids(zones: &[Zone], indices: impl IntoIterator<Item = usize>) -> Vec<String> {
        indices
            .into_iter()
            .map(|i| zones[i].path.display().to_string())
            .collect()
    }

    fn strings(v: &serde_json::Value) -> Vec<String> {
        v.as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|s| s.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Ids per pad, keyed like the fixture: piece names (drums) or `"lo-hi"` note ranges.
    fn pads_by_key(
        voice: InstrumentVoice,
        zones: &[Zone],
        plan: &Plan,
    ) -> Vec<(String, Vec<String>)> {
        const PIECES: [&str; DRUM_PIECES] = [
            "kick",
            "snare",
            "closedHat",
            "openHat",
            "floorTom",
            "rackTom",
            "clap",
            "crash",
        ];
        let mut out: Vec<(String, Vec<String>)> = Vec::new();
        for p in &plan.pads {
            let alts = ids(zones, p.alts.iter().map(|a| a.zone));
            if voice == InstrumentVoice::Drums {
                out.push((PIECES[p.pad - DRUM_START].to_string(), alts));
                continue;
            }
            let note = FIRST_MIDI + i32::try_from(p.pad - voice.pads().start).unwrap_or(0);
            match out.last_mut() {
                Some((key, last)) if *last == alts => {
                    let lo = key.split('-').next().unwrap_or_default().to_string();
                    *key = format!("{lo}-{note}");
                }
                _ => out.push((format!("{note}-{note}"), alts)),
            }
        }
        out
    }

    /// Union of every pad's alternatives, in the original zone order.
    fn played(plan: &Plan) -> Vec<usize> {
        let mut used: Vec<usize> = plan
            .pads
            .iter()
            .flat_map(|p| p.alts.iter().map(|a| a.zone))
            .collect();
        used.sort_unstable();
        used.dedup();
        used
    }

    #[test]
    fn zone_selection_fixtures_match_the_plan() {
        let mut names: Vec<String> = std::fs::read_dir(fixture_dir())
            .unwrap_or_else(|e| panic!("{e}"))
            .filter_map(|e| e.ok()?.file_name().into_string().ok())
            .filter(|n| n.ends_with(".json"))
            .collect();
        names.sort();
        let mut checked = 0;
        for name in names {
            let f = fixture(&name);
            let Some(expected) = f.get("expected") else {
                continue;
            };
            let voice = fixture_voice(&f);
            let zones: Vec<Zone> = f["zones"]
                .as_array()
                .unwrap_or_else(|| panic!("{name}: zones"))
                .iter()
                .map(fixture_zone)
                .collect();
            let plan = plan(voice, &zones);
            let want: Vec<(String, Vec<String>)> = expected["pads"]
                .as_object()
                .unwrap_or_else(|| panic!("{name}: pads"))
                .iter()
                .map(|(k, v)| (k.clone(), strings(v)))
                .collect();
            let mut got = pads_by_key(voice, &zones, &plan);
            let mut want_sorted = want.clone();
            got.sort();
            want_sorted.sort();
            assert_eq!(got, want_sorted, "{name}: pads");
            let used = played(&plan);
            assert_eq!(
                ids(&zones, used.iter().copied()),
                strings(&expected["played"]),
                "{name}: played"
            );
            if voice == InstrumentVoice::Drums {
                const PIECES: [&str; DRUM_PIECES] = [
                    "kick",
                    "snare",
                    "closedHat",
                    "openHat",
                    "floorTom",
                    "rackTom",
                    "clap",
                    "crash",
                ];
                let synth: Vec<String> = plan
                    .synth_drums
                    .iter()
                    .map(|&p| PIECES[p].to_string())
                    .collect();
                assert_eq!(
                    synth,
                    strings(&expected["synthDrums"]),
                    "{name}: synth drums"
                );
            }
            // The app sends only the played zones: the engine must plan them the same way.
            let subset: Vec<Zone> = used.iter().map(|&i| zones[i].clone()).collect();
            let mut again = pads_by_key(voice, &subset, &super::plan(voice, &subset));
            again.sort();
            assert_eq!(again, want_sorted, "{name}: plan of the downloaded subset");
            checked += 1;
        }
        assert!(checked >= 4, "only {checked} zone-selection fixtures");
    }

    #[test]
    fn sampled_pad_params_match_the_fixture() {
        let f = fixture("sampled-params.json");
        for (name, want) in f["voices"].as_object().unwrap_or_else(|| panic!("voices")) {
            let voice: InstrumentVoice =
                serde_json::from_value(serde_json::Value::String(name.clone()))
                    .unwrap_or_else(|e| panic!("{e}"));
            let mut z = Zone::basic("a", 0, 127, 60);
            z.piece = (voice == InstrumentVoice::Drums).then_some(Some(0));
            let plan = plan(voice, &[z]);
            let params = plan.pads[0].params;
            #[expect(clippy::cast_possible_truncation, reason = "test fixture values")]
            let (attack, release) = (
                want["attackMs"].as_f64().unwrap_or(-1.0) as f32,
                want["releaseMs"].as_f64().unwrap_or(-1.0) as f32,
            );
            assert!((params.attack_ms - attack).abs() < 1e-6, "{name}: attack");
            assert!(
                (params.release_ms - release).abs() < 1e-6,
                "{name}: release"
            );
        }
    }

    #[test]
    fn a_loop_ending_after_the_zone_limit_is_kept_without_a_fade_dip() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let path = dir.path().join("pad.wav");
        let sr = 8_000;
        // 20 s of constant level, loop end at 16 s (past the 15 s melodic limit).
        let level = 0.5f32;
        let audio = AudioBuffer::from_mono(sr, vec![level; 20 * sr as usize]);
        ssa_media::write_wav(&path, &audio, ssa_media::WavFormat::Float32)
            .unwrap_or_else(|e| panic!("{e}"));
        let loop_end = 16 * sr as usize;
        let decoded = decode_limited(&path, 0.0, MELODIC_ZONE_SECS, loop_end)
            .unwrap_or_else(|e| panic!("{e}"));
        let fade = secs_to_frames(TRUNCATE_FADE_MS / 1_000.0, sr);
        assert_eq!(decoded.frames(), loop_end + fade, "loop end plus the fade");
        // No dip anywhere before the wrap point (the last frame of the loop included).
        let dip = decoded.left[..loop_end]
            .iter()
            .chain(&decoded.right[..loop_end])
            .fold(level, |m, v| m.min(*v));
        assert!((dip - level).abs() < 1e-6, "dip to {dip} inside the loop");
        // The tail after the loop still fades out.
        assert!(decoded.left[loop_end + fade - 1].abs() < level * 0.01);
        // The memory estimate keeps the same frames.
        let estimate =
            estimate_bytes(&path, MELODIC_ZONE_SECS, loop_end).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(estimate, decoded.frames() * BYTES_PER_FRAME);
        // Without a loop, the 15 s cut still fades.
        let plain =
            decode_limited(&path, 0.0, MELODIC_ZONE_SECS, 0).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(plain.frames(), 15 * sr as usize);
        assert!(plain.left[plain.frames() - fade] < level);
    }

    #[test]
    fn loops_need_a_mode_and_ordered_points() {
        let mut z = Zone::basic("a", 60, 60, 60);
        z.loop_mode = ZoneLoopMode::Sustain;
        assert_eq!(z.sample_loop(), None);
        z.loop_frames = Some((1_000, 5_000));
        assert_eq!(
            z.sample_loop(),
            Some(SampleLoop {
                mode: LoopMode::Sustain,
                start: 1_000,
                end: 5_000
            })
        );
        z.loop_mode = ZoneLoopMode::OneShot;
        assert_eq!(z.sample_loop(), None);
        let plan = plan(InstrumentVoice::Piano, &[z]);
        assert_eq!(plan.pads[0].params.mode, PadMode::OneShot);
    }
}
