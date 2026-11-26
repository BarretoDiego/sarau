/// Planar output buses for one render call. All four slices have the same length (the
/// number of frames) and are zeroed before [`crate::AudioRenderer::render`] is called.
#[derive(Debug)]
pub struct OutputBlock<'a> {
    /// Master bus, left.
    pub master_left: &'a mut [f32],
    /// Master bus, right.
    pub master_right: &'a mut [f32],
    /// Cue (headphone pre-listen) bus, left.
    pub cue_left: &'a mut [f32],
    /// Cue (headphone pre-listen) bus, right.
    pub cue_right: &'a mut [f32],
}

impl OutputBlock<'_> {
    /// Number of frames in the block (length of the shortest bus).
    #[must_use]
    pub fn frames(&self) -> usize {
        self.master_left
            .len()
            .min(self.master_right.len())
            .min(self.cue_left.len())
            .min(self.cue_right.len())
    }
}

/// How the master and cue buses reach the device's channels.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum CueRouting {
    /// Channels 1/2 = master; the cue bus is discarded. A mono device gets the master
    /// downmix `(L + R) / 2`.
    #[default]
    MasterOnly,
    /// Single stereo output split for a DJ with one headphone/Y-cable:
    /// channel 1 = master mono, channel 2 = cue mono. A mono device gets master mono only.
    SplitMono,
    /// Channels 1/2 = master, 3/4 = cue (e.g. a 4-output DJ interface). Needs at least 4
    /// device channels; [`crate::start_output`] rejects devices with fewer.
    FourChannel,
}

impl CueRouting {
    /// Minimum number of device channels this routing needs.
    #[must_use]
    pub fn min_channels(self) -> u16 {
        match self {
            Self::MasterOnly => 1,
            Self::SplitMono => 2,
            Self::FourChannel => 4,
        }
    }
}

/// Interleaves `block` onto `device_channels` channels of `out` according to `routing`.
///
/// Writes `min(block.frames(), out.len() / device_channels)` frames; device channels not used
/// by the routing are written as zero. If the device has fewer channels than the routing
/// needs, the channels that exist are filled and the rest of the routing is dropped
/// (`start_output` refuses that case up front). Realtime-safe: no allocation.
pub fn interleave_block(
    block: &OutputBlock<'_>,
    routing: CueRouting,
    device_channels: usize,
    out: &mut [f32],
) {
    interleave_with(block, routing, device_channels, out, |s| s);
}

/// Generic form of [`interleave_block`] that converts each sample on the way out.
#[inline]
pub(crate) fn interleave_with<T: Copy>(
    block: &OutputBlock<'_>,
    routing: CueRouting,
    device_channels: usize,
    out: &mut [T],
    convert: impl Fn(f32) -> T,
) {
    if device_channels == 0 {
        return;
    }
    let frames = block.frames().min(out.len() / device_channels);
    let zero = convert(0.0);
    let ml = &block.master_left[..frames];
    let mr = &block.master_right[..frames];
    let cl = &block.cue_left[..frames];
    let cr = &block.cue_right[..frames];

    for (i, frame) in out
        .chunks_exact_mut(device_channels)
        .take(frames)
        .enumerate()
    {
        frame.fill(zero);
        let master_mono = 0.5 * (ml[i] + mr[i]);
        match (routing, device_channels) {
            (CueRouting::MasterOnly | CueRouting::SplitMono, 1) => frame[0] = convert(master_mono),
            (CueRouting::MasterOnly, _) => {
                frame[0] = convert(ml[i]);
                frame[1] = convert(mr[i]);
            }
            (CueRouting::SplitMono, _) => {
                frame[0] = convert(master_mono);
                frame[1] = convert(0.5 * (cl[i] + cr[i]));
            }
            (CueRouting::FourChannel, n) => {
                let sources = [ml[i], mr[i], cl[i], cr[i]];
                for (dst, &src) in frame.iter_mut().zip(&sources).take(n.min(4)) {
                    *dst = convert(src);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::float_cmp)]
    use super::*;

    struct Bufs {
        ml: Vec<f32>,
        mr: Vec<f32>,
        cl: Vec<f32>,
        cr: Vec<f32>,
    }

    impl Bufs {
        /// Distinct values per bus and frame: master L = 1+f, master R = 10+f, cue L = 100+f,
        /// cue R = 1000+f.
        fn new(frames: usize) -> Self {
            let f = |base: f32| (0..frames).map(|i| base + i as f32).collect::<Vec<_>>();
            Self {
                ml: f(1.0),
                mr: f(10.0),
                cl: f(100.0),
                cr: f(1000.0),
            }
        }

        fn block(&mut self) -> OutputBlock<'_> {
            OutputBlock {
                master_left: &mut self.ml,
                master_right: &mut self.mr,
                cue_left: &mut self.cl,
                cue_right: &mut self.cr,
            }
        }
    }

    fn run(routing: CueRouting, channels: usize, frames: usize) -> Vec<f32> {
        let mut b = Bufs::new(frames);
        let mut out = vec![f32::NAN; frames * channels];
        interleave_block(&b.block(), routing, channels, &mut out);
        out
    }

    #[test]
    fn master_only() {
        for ch in [2, 4, 6] {
            let out = run(CueRouting::MasterOnly, ch, 3);
            for (f, frame) in out.chunks(ch).enumerate() {
                let f = f as f32;
                assert_eq!(frame[0], 1.0 + f);
                assert_eq!(frame[1], 10.0 + f);
                assert!(frame[2..].iter().all(|&s| s == 0.0), "ch={ch} {frame:?}");
            }
        }
    }

    #[test]
    fn split_mono() {
        for ch in [2, 4, 6] {
            let out = run(CueRouting::SplitMono, ch, 3);
            for (f, frame) in out.chunks(ch).enumerate() {
                let f = f as f32;
                assert_eq!(frame[0], 0.5 * ((1.0 + f) + (10.0 + f)));
                assert_eq!(frame[1], 0.5 * ((100.0 + f) + (1000.0 + f)));
                assert!(frame[2..].iter().all(|&s| s == 0.0), "ch={ch} {frame:?}");
            }
        }
    }

    #[test]
    fn four_channel() {
        for ch in [4, 6] {
            let out = run(CueRouting::FourChannel, ch, 3);
            for (f, frame) in out.chunks(ch).enumerate() {
                let f = f as f32;
                assert_eq!(&frame[..4], &[1.0 + f, 10.0 + f, 100.0 + f, 1000.0 + f]);
                assert!(frame[4..].iter().all(|&s| s == 0.0), "ch={ch} {frame:?}");
            }
        }
        // Too few channels: fills what exists, no panic.
        let out = run(CueRouting::FourChannel, 2, 2);
        assert_eq!(out, vec![1.0, 10.0, 2.0, 11.0]);
    }

    #[test]
    fn mono_device_gets_master_downmix() {
        assert_eq!(run(CueRouting::MasterOnly, 1, 2), vec![5.5, 6.5]);
        assert_eq!(run(CueRouting::SplitMono, 1, 2), vec![5.5, 6.5]);
    }

    #[test]
    fn short_output_and_zero_channels_are_safe() {
        let mut b = Bufs::new(4);
        // Room for 1.5 frames of stereo: writes one frame, leaves the remainder untouched.
        let mut out = vec![f32::NAN; 3];
        interleave_block(&b.block(), CueRouting::MasterOnly, 2, &mut out);
        assert_eq!(&out[..2], &[1.0, 10.0]);
        assert!(out[2].is_nan());
        interleave_block(&b.block(), CueRouting::MasterOnly, 0, &mut out);
    }

    #[test]
    fn min_channels() {
        assert_eq!(CueRouting::MasterOnly.min_channels(), 1);
        assert_eq!(CueRouting::SplitMono.min_channels(), 2);
        assert_eq!(CueRouting::FourChannel.min_channels(), 4);
    }
}
