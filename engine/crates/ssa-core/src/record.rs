//! Master recording tap: the audio thread copies the post-limiter master into a
//! pre-allocated lock-free ring; a writer thread drains it (see `ssa-ffi` `recording.rs`).

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use rtrb::{Consumer, Producer, RingBuffer};

#[derive(Debug, Default)]
struct TapState {
    /// Set by the audio thread once the tap left the engine (no more samples will come).
    closed: AtomicBool,
    /// Frames the ring had no room for.
    dropped_frames: AtomicU64,
}

/// Audio-thread end: travels into the engine with [`crate::Command::StartRecording`].
pub struct RecordTap {
    producer: Producer<f32>,
    state: Arc<TapState>,
}

impl std::fmt::Debug for RecordTap {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RecordTap")
            .field("free_slots", &self.producer.slots())
            .finish_non_exhaustive()
    }
}

/// Writer end: drains interleaved `L R` samples.
pub struct RecordReader {
    consumer: Consumer<f32>,
    state: Arc<TapState>,
}

impl std::fmt::Debug for RecordReader {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RecordReader")
            .field("pending", &self.consumer.slots())
            .finish_non_exhaustive()
    }
}

/// Creates a tap with room for `capacity_frames` stereo frames (allocates; control thread).
#[must_use]
pub fn record_tap(capacity_frames: usize) -> (Box<RecordTap>, RecordReader) {
    let (producer, consumer) = RingBuffer::new(capacity_frames.max(1) * 2);
    let state = Arc::new(TapState::default());
    (
        Box::new(RecordTap {
            producer,
            state: Arc::clone(&state),
        }),
        RecordReader { consumer, state },
    )
}

impl RecordTap {
    /// Copies one segment; drops the whole segment (counted) if the ring is too full, so
    /// channels never slip. Realtime-safe.
    pub(crate) fn push(&mut self, left: &[f32], right: &[f32]) {
        let n = left.len().min(right.len());
        match self.producer.write_chunk_uninit(2 * n) {
            Ok(chunk) => {
                chunk.fill_from_iter(
                    left[..n]
                        .iter()
                        .zip(&right[..n])
                        .flat_map(|(&l, &r)| [l, r]),
                );
            }
            Err(_) => {
                self.state
                    .dropped_frames
                    .fetch_add(n as u64, Ordering::Relaxed);
            }
        }
    }

    /// Marks the end of the stream (called by the engine when the tap leaves it).
    pub(crate) fn close(&self) {
        self.state.closed.store(true, Ordering::Release);
    }
}

impl RecordReader {
    /// Appends every available sample (whole frames) to `out`; returns how many were added.
    pub fn read_into(&mut self, out: &mut Vec<f32>) -> usize {
        let n = self.consumer.slots() & !1;
        if n == 0 {
            return 0;
        }
        match self.consumer.read_chunk(n) {
            Ok(chunk) => {
                let (a, b) = chunk.as_slices();
                out.extend_from_slice(a);
                out.extend_from_slice(b);
                chunk.commit_all();
                n
            }
            Err(_) => 0,
        }
    }

    /// The engine dropped the tap: after this, a final [`Self::read_into`] gets the rest.
    #[must_use]
    pub fn is_closed(&self) -> bool {
        self.state.closed.load(Ordering::Acquire)
    }

    /// Frames lost because the ring was full (should stay 0).
    #[must_use]
    pub fn dropped_frames(&self) -> u64 {
        self.state.dropped_frames.load(Ordering::Relaxed)
    }
}
