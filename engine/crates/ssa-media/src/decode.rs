use std::fs::File;
use std::io::Cursor;
use std::path::Path;

use ssa_dsp::AudioBuffer;
use symphonia::core::codecs::audio::{AudioDecoder, AudioDecoderOptions};
use symphonia::core::errors::Error as SymphoniaError;
use symphonia::core::formats::probe::Hint;
use symphonia::core::formats::{FormatOptions, FormatReader, TrackType};
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::meta::MetadataOptions;

use crate::MediaError;

/// Minimum number of frames [`StreamingDecoder::next_chunk`] tries to return per chunk
/// (packets are accumulated until this is reached or the stream ends).
const CHUNK_FRAMES: usize = 4096;

/// A decoded chunk: planar `(left, right)` samples of equal length.
pub type Chunk = (Vec<f32>, Vec<f32>);

/// Decodes a whole file into memory.
///
/// # Errors
/// [`MediaError::Io`] if the file cannot be read, [`MediaError::Unsupported`] for unknown
/// formats, [`MediaError::NoAudioTrack`], or a decode error that is not a skippable bad packet.
pub fn decode_file(path: &Path) -> Result<AudioBuffer, MediaError> {
    StreamingDecoder::open(path)?.decode_to_end()
}

/// Decodes an in-memory file (e.g. a FLAC downloaded from Navidrome).
///
/// `extension_hint` (`"flac"`, `"mp3"`, ... without the dot) speeds up probing; the content is
/// still sniffed, so a wrong or missing hint is fine.
///
/// # Errors
/// Same as [`decode_file`].
pub fn decode_bytes(
    bytes: Vec<u8>,
    extension_hint: Option<&str>,
) -> Result<AudioBuffer, MediaError> {
    let mut hint = Hint::new();
    if let Some(ext) = extension_hint {
        hint.with_extension(ext.trim_start_matches('.'));
    }
    StreamingDecoder::from_source(Box::new(Cursor::new(bytes)), &hint)?.decode_to_end()
}

/// Progressive decoder: yields planar stereo chunks so playback can start before the whole
/// track is decoded.
///
/// Concatenating every chunk gives exactly what [`decode_file`] returns. Seeking is not
/// supported (yet): restart with [`StreamingDecoder::open`].
pub struct StreamingDecoder {
    format: Box<dyn FormatReader>,
    decoder: Box<dyn AudioDecoder>,
    track_id: u32,
    sample_rate: u32,
    total_frames: Option<u64>,
    /// Reused per-packet planar scratch (`copy_to_vecs_planar` resizes it).
    planes: Vec<Vec<f32>>,
    /// Chunk decoded during `open` when the container did not announce the sample rate.
    pending: Option<Chunk>,
    finished: bool,
}

impl std::fmt::Debug for StreamingDecoder {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StreamingDecoder")
            .field("track_id", &self.track_id)
            .field("sample_rate", &self.sample_rate)
            .field("total_frames", &self.total_frames)
            .field("finished", &self.finished)
            .finish_non_exhaustive()
    }
}

impl StreamingDecoder {
    /// Opens a file and prepares its default audio track for decoding.
    ///
    /// # Errors
    /// See [`decode_file`].
    pub fn open(path: &Path) -> Result<Self, MediaError> {
        let file = File::open(path)?;
        let mut hint = Hint::new();
        if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
            hint.with_extension(ext);
        }
        Self::from_source(Box::new(file), &hint)
    }

    fn from_source(source: Box<dyn MediaSource>, hint: &Hint) -> Result<Self, MediaError> {
        let mss = MediaSourceStream::new(source, Default::default());
        let format = symphonia::default::get_probe().probe(
            hint,
            mss,
            FormatOptions::default(),
            MetadataOptions::default(),
        )?;

        let track = format
            .default_track(TrackType::Audio)
            .ok_or(MediaError::NoAudioTrack)?;
        let params = track
            .codec_params
            .as_ref()
            .and_then(|p| p.audio())
            .ok_or(MediaError::NoAudioTrack)?;
        let decoder = symphonia::default::get_codecs()
            .make_audio_decoder(params, &AudioDecoderOptions::default())?;
        let track_id = track.id;
        let sample_rate = params.sample_rate.unwrap_or(0);
        let total_frames = track.num_frames;

        let mut this = Self {
            format,
            decoder,
            track_id,
            sample_rate,
            total_frames,
            planes: Vec::new(),
            pending: None,
            finished: false,
        };
        if this.sample_rate == 0 {
            // Rate only known from the first decoded buffer: decode one chunk now.
            this.pending = this.decode_chunk().transpose()?;
            if this.sample_rate == 0 {
                return Err(MediaError::Decode("unknown sample rate".into()));
            }
        }
        Ok(this)
    }

    /// Sample rate of the material, in Hz.
    #[must_use]
    pub fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    /// Total length in frames, if the container states it.
    #[must_use]
    pub fn total_frames(&self) -> Option<u64> {
        self.total_frames
    }

    /// Next chunk of planar `(left, right)` samples, at least a few thousand frames
    /// (the last one may be shorter). `None` at end of stream; after an error, `None` follows.
    pub fn next_chunk(&mut self) -> Option<Result<Chunk, MediaError>> {
        if let Some(chunk) = self.pending.take() {
            return Some(Ok(chunk));
        }
        self.decode_chunk()
    }

    fn decode_to_end(mut self) -> Result<AudioBuffer, MediaError> {
        let capacity = self
            .total_frames
            .and_then(|n| usize::try_from(n).ok())
            .unwrap_or(0)
            // Do not trust a corrupt header for a giant pre-allocation.
            .min(48_000 * 60 * 60);
        let mut left = Vec::with_capacity(capacity);
        let mut right = Vec::with_capacity(capacity);
        while let Some(chunk) = self.next_chunk() {
            let (l, r) = chunk?;
            left.extend_from_slice(&l);
            right.extend_from_slice(&r);
        }
        Ok(AudioBuffer::from_stereo(self.sample_rate, left, right))
    }

    fn decode_chunk(&mut self) -> Option<Result<Chunk, MediaError>> {
        if self.finished {
            return None;
        }
        let mut left = Vec::with_capacity(CHUNK_FRAMES * 2);
        let mut right = Vec::with_capacity(CHUNK_FRAMES * 2);
        while left.len() < CHUNK_FRAMES {
            match self.decode_packet(&mut left, &mut right) {
                Ok(true) => {}
                Ok(false) => {
                    self.finished = true;
                    break;
                }
                Err(e) => {
                    self.finished = true;
                    return Some(Err(e));
                }
            }
        }
        if left.is_empty() {
            None
        } else {
            Some(Ok((left, right)))
        }
    }

    /// Decodes one packet of our track and appends it. `Ok(false)` at end of stream.
    fn decode_packet(
        &mut self,
        left: &mut Vec<f32>,
        right: &mut Vec<f32>,
    ) -> Result<bool, MediaError> {
        loop {
            let packet = match self.format.next_packet() {
                Ok(Some(p)) => p,
                Ok(None) => return Ok(false),
                // Chained streams (new track list) are treated as the end of the track.
                Err(SymphoniaError::ResetRequired) => return Ok(false),
                Err(SymphoniaError::IoError(e))
                    if e.kind() == std::io::ErrorKind::UnexpectedEof =>
                {
                    return Ok(false);
                }
                Err(e) => return Err(e.into()),
            };
            if packet.track_id != self.track_id {
                continue;
            }
            match self.decoder.decode(&packet) {
                Ok(buf) => {
                    if buf.frames() == 0 {
                        continue;
                    }
                    if self.sample_rate == 0 {
                        self.sample_rate = buf.spec().rate();
                    }
                    buf.copy_to_vecs_planar::<f32>(&mut self.planes);
                    let Some(first) = self.planes.first() else {
                        continue;
                    };
                    let second = self.planes.get(1).unwrap_or(first);
                    left.extend_from_slice(first);
                    right.extend_from_slice(second);
                    return Ok(true);
                }
                // Bad packet: skip it, as symphonia's reference decode loop does.
                Err(SymphoniaError::DecodeError(_) | SymphoniaError::IoError(_)) => {}
                Err(e) => return Err(e.into()),
            }
        }
    }
}
