//! Tests that open a real output device. Run with `cargo test -p ssa-io -- --ignored`.
#![allow(clippy::unwrap_used, clippy::expect_used, missing_docs)]

use std::time::Duration;

use ssa_io::{
    AudioRenderer, CueRouting, IoError, OutputBlock, OutputConfig, list_output_devices,
    start_output,
};

/// Quiet 440 Hz sine on master, nothing on cue.
struct Sine {
    phase: f32,
    step: f32,
}

impl AudioRenderer for Sine {
    fn prepare(&mut self, sample_rate: u32, _max_frames: usize) {
        self.step = 440.0 / sample_rate as f32;
    }

    fn render(&mut self, out: &mut OutputBlock<'_>) {
        for i in 0..out.frames() {
            let v = 0.1 * (std::f32::consts::TAU * self.phase).sin();
            out.master_left[i] = v;
            out.master_right[i] = v;
            self.phase = (self.phase + self.step).fract();
        }
    }
}

#[test]
#[ignore = "opens a real audio device and plays a short tone"]
fn plays_440hz_tone_on_default_device() {
    let devices = list_output_devices().unwrap();
    eprintln!("output devices: {devices:?}");
    assert!(!devices.is_empty());

    let stream = start_output(
        OutputConfig {
            buffer_frames: Some(256),
            ..OutputConfig::default()
        },
        Sine {
            phase: 0.0,
            step: 0.0,
        },
    )
    .unwrap();
    eprintln!("opened: {:?}", stream.info());
    std::thread::sleep(Duration::from_millis(800));
    eprintln!(
        "xruns: {}, stream errors: {}",
        stream.xruns(),
        stream.stream_errors()
    );
    assert_eq!(stream.stream_errors(), 0);
    drop(stream);
}

#[test]
#[ignore = "opens a real audio device"]
fn four_channel_on_stereo_device_is_an_error() {
    match start_output(
        OutputConfig {
            routing: CueRouting::FourChannel,
            ..OutputConfig::default()
        },
        Sine {
            phase: 0.0,
            step: 0.0,
        },
    ) {
        Err(IoError::NotEnoughChannels {
            required: 4,
            available,
            ..
        }) => {
            eprintln!("as expected: default device offers {available} channels");
        }
        Ok(s) => eprintln!("default device has >= 4 channels: {:?}", s.info()),
        Err(e) => panic!("unexpected error: {e}"),
    }
}

#[test]
#[ignore = "queries the audio host"]
fn unknown_device_name_is_reported() {
    let r = start_output(
        OutputConfig {
            device_name: Some("no such device ✕".into()),
            ..OutputConfig::default()
        },
        Sine {
            phase: 0.0,
            step: 0.0,
        },
    );
    assert!(matches!(r, Err(IoError::DeviceNotFound(_))));
}
