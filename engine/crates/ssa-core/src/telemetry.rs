use std::sync::atomic::{AtomicBool, AtomicI8, AtomicU32, AtomicU64, Ordering};

/// `f64` stored in an `AtomicU64` (bit pattern), lock-free on every target we ship.
#[derive(Debug, Default)]
pub(crate) struct AtomicF64(AtomicU64);

impl AtomicF64 {
    pub(crate) fn store(&self, v: f64) {
        self.0.store(v.to_bits(), Ordering::Relaxed);
    }
    pub(crate) fn load(&self) -> f64 {
        f64::from_bits(self.0.load(Ordering::Relaxed))
    }
}

/// `f32` stored in an `AtomicU32`.
#[derive(Debug, Default)]
pub(crate) struct AtomicF32(AtomicU32);

impl AtomicF32 {
    pub(crate) fn store(&self, v: f32) {
        self.0.store(v.to_bits(), Ordering::Relaxed);
    }
    pub(crate) fn load(&self) -> f32 {
        f32::from_bits(self.0.load(Ordering::Relaxed))
    }
}

/// Hot values written by the audio thread every block and read by the UI at 60–120 Hz
/// without crossing a queue (shared memory, `audio-engine.md` §9).
#[derive(Debug, Default)]
pub(crate) struct DeckTelemetry {
    pub(crate) loaded: AtomicBool,
    pub(crate) playing: AtomicBool,
    pub(crate) position_secs: AtomicF64,
    pub(crate) duration_secs: AtomicF64,
    pub(crate) rate: AtomicF64,
    pub(crate) tempo: AtomicF64,
    pub(crate) effective_bpm: AtomicF64,
    pub(crate) loop_start_secs: AtomicF64,
    pub(crate) loop_end_secs: AtomicF64,
    pub(crate) loop_active: AtomicBool,
    pub(crate) keylock: AtomicBool,
    /// Deck index followed by SYNC, `-1` when not synced.
    pub(crate) synced_to: AtomicI8,
    pub(crate) hot_cues: [AtomicF64; crate::HOT_CUES],
    pub(crate) vu: AtomicF32,
    pub(crate) ended: AtomicBool,
}

#[derive(Debug, Default)]
pub(crate) struct Telemetry {
    pub(crate) decks: Vec<DeckTelemetry>,
    pub(crate) frame: AtomicU64,
    pub(crate) master_vu: AtomicF32,
    pub(crate) cue_vu: AtomicF32,
    pub(crate) pads_vu: AtomicF32,
    pub(crate) active_voices: AtomicU32,
    pub(crate) preview_voices: AtomicU32,
    pub(crate) dsp_load: AtomicF32,
    pub(crate) limiter_gain: AtomicF32,
    pub(crate) dropped_garbage: AtomicU64,
}

/// One deck as seen by the UI.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct DeckSnapshot {
    /// A track is loaded.
    pub loaded: bool,
    /// Transport running.
    pub playing: bool,
    /// Rendered position in seconds (subtract output latency for the audible position).
    pub position_secs: f64,
    /// Track length.
    pub duration_secs: f64,
    /// Instantaneous rate including jog/scratch.
    pub rate: f64,
    /// Tempo fader ratio.
    pub tempo: f64,
    /// Original BPM × tempo, if the track has a beatgrid.
    pub effective_bpm: Option<f64>,
    /// Active loop `(start, end)` in seconds.
    pub loop_secs: Option<(f64, f64)>,
    /// Keylock on.
    pub keylock: bool,
    /// Deck followed by SYNC.
    pub synced_to: Option<usize>,
    /// Hot cue positions in seconds.
    pub hot_cues: [Option<f64>; crate::HOT_CUES],
    /// Post-fader peak level (decaying).
    pub vu: f32,
    /// Reached the end of the track.
    pub ended: bool,
}

/// Whole-engine snapshot for the UI.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct EngineSnapshot {
    /// Per-deck state.
    pub decks: Vec<DeckSnapshot>,
    /// Engine frame clock (frames rendered so far).
    pub frame: u64,
    /// Master peak level.
    pub master_vu: f32,
    /// Headphone peak level.
    pub cue_vu: f32,
    /// Pads bus peak level.
    pub pads_vu: f32,
    /// Sampler voices currently sounding.
    pub active_voices: u32,
    /// Voices sounding on the preview bus (library preview).
    pub preview_voices: u32,
    /// Render time / block duration (1.0 = about to drop out).
    pub dsp_load: f32,
    /// Master limiter gain (1.0 = not limiting).
    pub limiter_gain: f32,
    /// Objects leaked because the garbage queue was full (should stay 0).
    pub dropped_garbage: u64,
}

impl Telemetry {
    pub(crate) fn new(decks: usize) -> Self {
        let t = Self {
            decks: (0..decks).map(|_| DeckTelemetry::default()).collect(),
            ..Self::default()
        };
        for d in &t.decks {
            d.synced_to.store(-1, Ordering::Relaxed);
            for c in &d.hot_cues {
                c.store(f64::NAN);
            }
        }
        t.limiter_gain.store(1.0);
        t
    }

    pub(crate) fn snapshot(&self) -> EngineSnapshot {
        let decks = self
            .decks
            .iter()
            .map(|d| {
                let bpm = d.effective_bpm.load();
                let loop_active = d.loop_active.load(Ordering::Relaxed);
                let synced = d.synced_to.load(Ordering::Relaxed);
                DeckSnapshot {
                    loaded: d.loaded.load(Ordering::Relaxed),
                    playing: d.playing.load(Ordering::Relaxed),
                    position_secs: d.position_secs.load(),
                    duration_secs: d.duration_secs.load(),
                    rate: d.rate.load(),
                    tempo: d.tempo.load(),
                    effective_bpm: (bpm > 0.0).then_some(bpm),
                    loop_secs: loop_active
                        .then(|| (d.loop_start_secs.load(), d.loop_end_secs.load())),
                    keylock: d.keylock.load(Ordering::Relaxed),
                    synced_to: usize::try_from(synced).ok(),
                    hot_cues: std::array::from_fn(|i| {
                        let v = d.hot_cues[i].load();
                        (!v.is_nan()).then_some(v)
                    }),
                    vu: d.vu.load(),
                    ended: d.ended.load(Ordering::Relaxed),
                }
            })
            .collect();
        EngineSnapshot {
            decks,
            frame: self.frame.load(Ordering::Relaxed),
            master_vu: self.master_vu.load(),
            cue_vu: self.cue_vu.load(),
            pads_vu: self.pads_vu.load(),
            active_voices: self.active_voices.load(Ordering::Relaxed),
            preview_voices: self.preview_voices.load(Ordering::Relaxed),
            dsp_load: self.dsp_load.load(),
            limiter_gain: self.limiter_gain.load(),
            dropped_garbage: self.dropped_garbage.load(Ordering::Relaxed),
        }
    }
}
