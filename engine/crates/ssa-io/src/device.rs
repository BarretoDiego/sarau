use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{
    BufferSize, Device, ErrorKind, FromSample, I24, SampleFormat, SizedSample, StreamConfig,
    SupportedStreamConfig,
};

use crate::{AudioRenderer, CueRouting, DEFAULT_MAX_FRAMES, RenderDriver};

/// Errors opening or running an output device.
#[derive(Debug, thiserror::Error)]
pub enum IoError {
    /// The host has no default output device.
    #[error("no output device available")]
    NoDevice,
    /// No output device has the requested name.
    #[error("output device not found: {0}")]
    DeviceNotFound(String),
    /// The routing needs more channels than the device offers.
    #[error(
        "routing {routing:?} needs {required} output channels, device offers at most {available}"
    )]
    NotEnoughChannels {
        /// Requested routing.
        routing: CueRouting,
        /// Channels the routing needs.
        required: u16,
        /// Most channels any supported device config offers.
        available: u16,
    },
    /// No supported configuration matches the requested sample rate / channels.
    #[error("unsupported output configuration: {0}")]
    UnsupportedConfig(String),
    /// The device only offers a sample format this crate does not convert to.
    #[error("unsupported device sample format: {0}")]
    UnsupportedSampleFormat(String),
    /// Error reported by the platform backend.
    #[error("audio backend error: {0}")]
    Backend(#[from] cpal::Error),
}

/// What to open in [`start_output`].
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct OutputConfig {
    /// Device name as returned by [`list_output_devices`]; `None` = system default output.
    pub device_name: Option<String>,
    /// Fixed buffer size in frames; `None` = backend default.
    pub buffer_frames: Option<u32>,
    /// Sample rate in Hz; `None` = the device's current/default rate.
    pub sample_rate: Option<u32>,
    /// Master/cue channel routing.
    pub routing: CueRouting,
}

/// What was actually opened.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OutputInfo {
    /// Device name.
    pub device_name: String,
    /// Stream sample rate in Hz.
    pub sample_rate: u32,
    /// Device channel count used by the stream.
    pub channels: u16,
    /// Buffer size in frames, if the backend reports one.
    pub buffer_frames: Option<u32>,
    /// Routing in effect.
    pub routing: CueRouting,
}

/// A running output stream. Dropping it stops the device.
pub struct OutputStream {
    _stream: cpal::Stream,
    info: OutputInfo,
    xruns: Arc<AtomicU64>,
    stream_errors: Arc<AtomicU64>,
}

impl std::fmt::Debug for OutputStream {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OutputStream")
            .field("info", &self.info)
            .field("xruns", &self.xruns())
            .field("stream_errors", &self.stream_errors())
            .finish_non_exhaustive()
    }
}

impl OutputStream {
    /// Device, rate, channels and buffer actually in use.
    #[must_use]
    pub fn info(&self) -> &OutputInfo {
        &self.info
    }

    /// Buffer under/overruns reported by the backend since the stream started.
    #[must_use]
    pub fn xruns(&self) -> u64 {
        self.xruns.load(Ordering::Relaxed)
    }

    /// Other (non-xrun) errors reported by the backend while running, e.g. device unplugged.
    #[must_use]
    pub fn stream_errors(&self) -> u64 {
        self.stream_errors.load(Ordering::Relaxed)
    }
}

fn device_name(device: &Device) -> String {
    device
        .description()
        .map_or_else(|_| device.to_string(), |d| d.name().to_owned())
}

/// Names of the host's output devices (default host).
///
/// # Errors
/// [`IoError::Backend`] if the host cannot enumerate devices.
pub fn list_output_devices() -> Result<Vec<String>, IoError> {
    let host = cpal::default_host();
    Ok(host.output_devices()?.map(|d| device_name(&d)).collect())
}

fn is_supported_format(format: SampleFormat) -> bool {
    matches!(
        format,
        SampleFormat::F32
            | SampleFormat::F64
            | SampleFormat::I16
            | SampleFormat::I24
            | SampleFormat::I32
            | SampleFormat::I8
            | SampleFormat::U8
            | SampleFormat::U16
    )
}

/// Picks a supported config: the device default when it fits, otherwise the closest range
/// offering the rate, enough channels and a convertible format.
fn choose_config(device: &Device, config: &OutputConfig) -> Result<SupportedStreamConfig, IoError> {
    let required = config.routing.min_channels();
    let default = device.default_output_config()?;
    let wanted_rate = config.sample_rate.unwrap_or(default.sample_rate());

    let default_fits = default.channels() >= required
        && default.sample_rate() == wanted_rate
        && is_supported_format(default.sample_format());
    if default_fits {
        return Ok(default);
    }

    let ranges: Vec<_> = device.supported_output_configs()?.collect();
    let available = ranges
        .iter()
        .map(cpal::SupportedStreamConfigRange::channels)
        .max()
        .unwrap_or(0);
    if available < required {
        return Err(IoError::NotEnoughChannels {
            routing: config.routing,
            required,
            available,
        });
    }
    let mut candidates: Vec<_> = ranges
        .into_iter()
        .filter(|r| {
            r.channels() >= required
                && is_supported_format(r.sample_format())
                && r.contains_rate(wanted_rate)
        })
        .collect();
    // Prefer the default's format, then the fewest channels that satisfy the routing.
    candidates.sort_by_key(|r| (r.sample_format() != default.sample_format(), r.channels()));
    candidates
        .into_iter()
        .next()
        .map(|r| r.with_sample_rate(wanted_rate))
        .ok_or_else(|| {
            if is_supported_format(default.sample_format()) {
                IoError::UnsupportedConfig(format!("{wanted_rate} Hz with >= {required} channels"))
            } else {
                IoError::UnsupportedSampleFormat(default.sample_format().to_string())
            }
        })
}

/// Opens an output device and starts calling `renderer` from its audio thread.
///
/// # Errors
/// [`IoError::DeviceNotFound`] / [`IoError::NoDevice`], [`IoError::NotEnoughChannels`]
/// (e.g. [`CueRouting::FourChannel`] on a stereo device), [`IoError::UnsupportedConfig`],
/// [`IoError::UnsupportedSampleFormat`] or a backend error.
pub fn start_output<R: AudioRenderer>(
    config: OutputConfig,
    mut renderer: R,
) -> Result<OutputStream, IoError> {
    let host = cpal::default_host();
    let device = match &config.device_name {
        Some(name) => host
            .output_devices()?
            .find(|d| device_name(d) == *name || d.to_string() == *name)
            .ok_or_else(|| IoError::DeviceNotFound(name.clone()))?,
        None => host.default_output_device().ok_or(IoError::NoDevice)?,
    };
    let name = device_name(&device);
    let supported = choose_config(&device, &config)?;
    let sample_format = supported.sample_format();
    let mut stream_config: StreamConfig = supported.config();
    if let Some(frames) = config.buffer_frames {
        stream_config.buffer_size = BufferSize::Fixed(frames);
    }

    let max_frames = config
        .buffer_frames
        .and_then(|f| usize::try_from(f).ok())
        .unwrap_or(0)
        .max(DEFAULT_MAX_FRAMES);
    renderer.prepare(stream_config.sample_rate, max_frames);
    let driver = RenderDriver::new(
        renderer,
        config.routing,
        usize::from(stream_config.channels),
        max_frames,
    );

    let xruns = Arc::new(AtomicU64::new(0));
    let stream_errors = Arc::new(AtomicU64::new(0));
    let stream = match sample_format {
        SampleFormat::F32 => {
            build::<f32, R>(&device, &stream_config, driver, &xruns, &stream_errors)
        }
        SampleFormat::F64 => {
            build::<f64, R>(&device, &stream_config, driver, &xruns, &stream_errors)
        }
        SampleFormat::I16 => {
            build::<i16, R>(&device, &stream_config, driver, &xruns, &stream_errors)
        }
        SampleFormat::I24 => {
            build::<I24, R>(&device, &stream_config, driver, &xruns, &stream_errors)
        }
        SampleFormat::I32 => {
            build::<i32, R>(&device, &stream_config, driver, &xruns, &stream_errors)
        }
        SampleFormat::I8 => build::<i8, R>(&device, &stream_config, driver, &xruns, &stream_errors),
        SampleFormat::U8 => build::<u8, R>(&device, &stream_config, driver, &xruns, &stream_errors),
        SampleFormat::U16 => {
            build::<u16, R>(&device, &stream_config, driver, &xruns, &stream_errors)
        }
        other => return Err(IoError::UnsupportedSampleFormat(other.to_string())),
    }?;
    stream.play()?;

    let buffer_frames = stream.buffer_size().ok().or(config.buffer_frames);
    Ok(OutputStream {
        _stream: stream,
        info: OutputInfo {
            device_name: name,
            sample_rate: stream_config.sample_rate,
            channels: stream_config.channels,
            buffer_frames,
            routing: config.routing,
        },
        xruns,
        stream_errors,
    })
}

fn build<T, R>(
    device: &Device,
    config: &StreamConfig,
    mut driver: RenderDriver<R>,
    xruns: &Arc<AtomicU64>,
    stream_errors: &Arc<AtomicU64>,
) -> Result<cpal::Stream, IoError>
where
    T: SizedSample + FromSample<f32>,
    R: AudioRenderer,
{
    let xruns = Arc::clone(xruns);
    let stream_errors = Arc::clone(stream_errors);
    // Not the audio thread, but keep it to a single atomic increment anyway.
    let on_error = move |err: cpal::Error| {
        let counter = if err.kind() == ErrorKind::Xrun {
            &xruns
        } else {
            &stream_errors
        };
        counter.fetch_add(1, Ordering::Relaxed);
    };
    let stream = device.build_output_stream::<T, _, _>(
        *config,
        move |data: &mut [T], _info: &cpal::OutputCallbackInfo| driver.process(data),
        on_error,
        None,
    )?;
    Ok(stream)
}
