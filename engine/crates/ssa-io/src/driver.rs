use cpal::FromSample;

use crate::routing::interleave_with;
use crate::{AudioRenderer, CueRouting, OutputBlock};

/// Scratch size used by [`crate::start_output`] unless the requested buffer is larger.
pub const DEFAULT_MAX_FRAMES: usize = 8192;

/// Allocation-free core of the device callback.
///
/// Owns the four planar scratch buses (allocated once, in [`RenderDriver::new`]) and turns an
/// interleaved device buffer of any length into renderer calls of at most `max_frames` frames.
#[derive(Debug)]
pub struct RenderDriver<R> {
    renderer: R,
    buses: [Vec<f32>; 4],
    routing: CueRouting,
    channels: usize,
}

impl<R: AudioRenderer> RenderDriver<R> {
    /// Allocates scratch for `max_frames` (at least 1) frames. Does not call
    /// [`AudioRenderer::prepare`]; the caller does that with the device's sample rate.
    #[must_use]
    pub fn new(
        renderer: R,
        routing: CueRouting,
        device_channels: usize,
        max_frames: usize,
    ) -> Self {
        let max_frames = max_frames.max(1);
        Self {
            renderer,
            buses: std::array::from_fn(|_| vec![0.0; max_frames]),
            routing,
            channels: device_channels,
        }
    }

    /// Largest number of frames handed to the renderer per call.
    #[must_use]
    pub fn max_frames(&self) -> usize {
        self.buses[0].len()
    }

    /// Device channel count this driver interleaves for.
    #[must_use]
    pub fn channels(&self) -> usize {
        self.channels
    }

    /// Routing in use.
    #[must_use]
    pub fn routing(&self) -> CueRouting {
        self.routing
    }

    /// The wrapped renderer.
    pub fn renderer(&self) -> &R {
        &self.renderer
    }

    /// The wrapped renderer, mutably.
    pub fn renderer_mut(&mut self) -> &mut R {
        &mut self.renderer
    }

    /// Fills an interleaved device buffer, converting to the device sample type.
    ///
    /// Realtime-safe: no allocation, no locks. A trailing partial frame (length not a
    /// multiple of the channel count) is written as silence.
    pub fn process<T: Copy + FromSample<f32>>(&mut self, out: &mut [T]) {
        let silence = T::from_sample_(0.0);
        if self.channels == 0 {
            out.fill(silence);
            return;
        }
        let total_frames = out.len() / self.channels;
        let max = self.max_frames();
        let mut done = 0;
        while done < total_frames {
            let n = (total_frames - done).min(max);
            let [ml, mr, cl, cr] = &mut self.buses;
            let mut block = OutputBlock {
                master_left: &mut ml[..n],
                master_right: &mut mr[..n],
                cue_left: &mut cl[..n],
                cue_right: &mut cr[..n],
            };
            block.master_left.fill(0.0);
            block.master_right.fill(0.0);
            block.cue_left.fill(0.0);
            block.cue_right.fill(0.0);
            self.renderer.render(&mut block);
            let dst = &mut out[done * self.channels..(done + n) * self.channels];
            interleave_with(&block, self.routing, self.channels, dst, T::from_sample_);
            done += n;
        }
        out[total_frames * self.channels..].fill(silence);
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::float_cmp)]
    use super::*;

    /// Writes a running frame counter to master L, its negative to master R, 0.25 to cue,
    /// and records every block size it was asked for.
    #[derive(Default)]
    struct Counter {
        next: u32,
        calls: Vec<usize>,
    }

    impl AudioRenderer for Counter {
        fn render(&mut self, out: &mut OutputBlock<'_>) {
            self.calls.push(out.frames());
            for i in 0..out.frames() {
                // Rendering must start from zeroed buses.
                assert_eq!(out.master_left[i], 0.0);
                assert_eq!(out.cue_right[i], 0.0);
                let v = self.next as f32;
                out.master_left[i] = v;
                out.master_right[i] = -v;
                out.cue_left[i] = 0.25;
                out.cue_right[i] = 0.25;
                self.next += 1;
            }
        }
    }

    #[test]
    fn renders_in_chunks_when_buffer_exceeds_max() {
        let mut d = RenderDriver::new(Counter::default(), CueRouting::FourChannel, 4, 64);
        let mut out = vec![f32::NAN; 150 * 4];
        d.process(&mut out);
        assert_eq!(d.renderer().calls, vec![64, 64, 22]);
        for (f, frame) in out.chunks(4).enumerate() {
            assert_eq!(frame, &[f as f32, -(f as f32), 0.25, 0.25]);
        }
        // Continuity across successive callbacks.
        let mut out = vec![0.0f32; 10 * 4];
        d.process(&mut out);
        assert_eq!(out[0], 150.0);
        assert_eq!(d.renderer().calls.last(), Some(&10));
    }

    #[test]
    fn small_buffer_single_call_and_stereo_routing() {
        let mut d = RenderDriver::new(
            Counter::default(),
            CueRouting::MasterOnly,
            2,
            DEFAULT_MAX_FRAMES,
        );
        let mut out = vec![1.0f32; 32 * 2];
        d.process(&mut out);
        assert_eq!(d.renderer().calls, vec![32]);
        assert_eq!(&out[..4], &[0.0, -0.0, 1.0, -1.0]);
    }

    #[test]
    fn converts_to_integer_formats_and_silences_partial_frame() {
        struct Half;
        impl AudioRenderer for Half {
            fn render(&mut self, out: &mut OutputBlock<'_>) {
                out.master_left.fill(0.5);
                out.master_right.fill(-1.0);
            }
        }
        let mut d = RenderDriver::new(Half, CueRouting::MasterOnly, 2, 4);
        let mut out = vec![7i16; 2 * 5 + 1];
        d.process(&mut out);
        assert_eq!(&out[..4], &[16_384, -32_768, 16_384, -32_768]);
        assert_eq!(out[10], 0, "trailing partial frame is silence");

        let mut out32 = vec![7i32; 4];
        d.process(&mut out32);
        assert_eq!(out32, vec![1 << 30, i32::MIN, 1 << 30, i32::MIN]);
    }

    #[test]
    fn zero_channels_outputs_silence() {
        let mut d = RenderDriver::new(Counter::default(), CueRouting::MasterOnly, 0, 16);
        let mut out = vec![1.0f32; 8];
        d.process(&mut out);
        assert!(out.iter().all(|&s| s == 0.0));
        assert!(d.renderer().calls.is_empty());
    }
}
