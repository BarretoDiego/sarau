use symphonia::core::errors::Error as SymphoniaError;

/// Errors from decoding or writing media.
#[derive(Debug, thiserror::Error)]
pub enum MediaError {
    /// Underlying file or stream I/O failed.
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    /// The container or codec is not supported (or the data is not recognisable media).
    #[error("unsupported media: {0}")]
    Unsupported(String),
    /// The stream is malformed beyond what can be skipped.
    #[error("decode error: {0}")]
    Decode(String),
    /// The container has no decodable audio track.
    #[error("no audio track found")]
    NoAudioTrack,
    /// A decoder safety limit was hit (e.g. absurd allocation requested by a malicious file).
    #[error("decoder limit reached: {0}")]
    Limit(String),
    /// The caller passed something that cannot be encoded (e.g. sample rate 0, file too large).
    #[error("invalid input: {0}")]
    InvalidInput(String),
}

impl From<SymphoniaError> for MediaError {
    fn from(err: SymphoniaError) -> Self {
        match err {
            SymphoniaError::IoError(e) => Self::Io(e),
            SymphoniaError::DecodeError(msg) => Self::Decode(msg.to_owned()),
            SymphoniaError::Unsupported(msg) => Self::Unsupported(msg.to_owned()),
            SymphoniaError::LimitError(msg) => Self::Limit(msg.to_owned()),
            other => Self::Decode(other.to_string()),
        }
    }
}
