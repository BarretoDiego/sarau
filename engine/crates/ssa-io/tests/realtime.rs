//! The device callback core must not allocate (`audio-engine.md` §3.2).
#![allow(clippy::unwrap_used, clippy::expect_used, missing_docs)]

use assert_no_alloc::{AllocDisabler, assert_no_alloc};
use ssa_io::{AudioRenderer, CueRouting, OutputBlock, RenderDriver};

#[global_allocator]
static ALLOC: AllocDisabler = AllocDisabler;

struct Noise(u32);

impl AudioRenderer for Noise {
    fn render(&mut self, out: &mut OutputBlock<'_>) {
        for i in 0..out.frames() {
            self.0 = self.0.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let v = (self.0 >> 8) as f32 / (1u32 << 24) as f32 - 0.5;
            out.master_left[i] = v;
            out.master_right[i] = -v;
            out.cue_left[i] = v * 0.5;
            out.cue_right[i] = v * 0.25;
        }
    }
}

#[test]
fn process_does_not_allocate_for_any_format_or_routing() {
    for routing in [
        CueRouting::MasterOnly,
        CueRouting::SplitMono,
        CueRouting::FourChannel,
    ] {
        for channels in [2usize, 4, 6] {
            let mut driver = RenderDriver::new(Noise(1), routing, channels, 256);
            // Larger than max_frames to exercise chunking.
            let mut f = vec![0.0f32; 1000 * channels];
            let mut i16s = vec![0i16; 1000 * channels];
            let mut i32s = vec![0i32; 1000 * channels];
            assert_no_alloc(|| {
                driver.process(&mut f);
                driver.process(&mut i16s);
                driver.process(&mut i32s);
            });
            assert!(f.iter().any(|&s| s != 0.0));
        }
    }
}
