//! Streaming file responses with strong `ETag`, `If-None-Match` (304) and single `Range` (206/416).
//! Files are never loaded whole into memory.

use std::io::SeekFrom;
use std::path::Path;

use axum::body::Body;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::Response;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio_util::io::ReaderStream;

use crate::error::{ApiError, ApiResult};

/// Byte range requested by the client (inclusive end).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ByteRange {
    /// First byte.
    pub start: u64,
    /// Last byte (inclusive).
    pub end: u64,
}

/// Outcome of parsing a `Range` header against a resource length.
#[derive(Debug, PartialEq, Eq)]
pub enum RangeOutcome {
    /// No (usable) range: send the full body.
    Full,
    /// One satisfiable range.
    Partial(ByteRange),
    /// Syntactically valid but unsatisfiable.
    Unsatisfiable,
}

/// Parses a single `bytes=` range. Multi-range requests fall back to the full body.
pub fn parse_range(value: &str, len: u64) -> RangeOutcome {
    let Some(spec) = value.trim().strip_prefix("bytes=") else {
        return RangeOutcome::Full;
    };
    if spec.contains(',') {
        return RangeOutcome::Full;
    }
    let Some((a, b)) = spec.trim().split_once('-') else {
        return RangeOutcome::Full;
    };
    let (a, b) = (a.trim(), b.trim());
    let range = if a.is_empty() {
        let Ok(suffix) = b.parse::<u64>() else {
            return RangeOutcome::Full;
        };
        if suffix == 0 || len == 0 {
            return RangeOutcome::Unsatisfiable;
        }
        ByteRange {
            start: len.saturating_sub(suffix),
            end: len - 1,
        }
    } else {
        let Ok(start) = a.parse::<u64>() else {
            return RangeOutcome::Full;
        };
        let end = if b.is_empty() {
            len.saturating_sub(1)
        } else {
            match b.parse::<u64>() {
                Ok(e) if e >= start => e.min(len.saturating_sub(1)),
                _ => return RangeOutcome::Full,
            }
        };
        if start >= len {
            return RangeOutcome::Unsatisfiable;
        }
        ByteRange { start, end }
    };
    RangeOutcome::Partial(range)
}

/// Whether an `If-None-Match` header matches the (unquoted) entity tag.
pub fn if_none_match(headers: &HeaderMap, etag: &str) -> bool {
    headers
        .get_all(header::IF_NONE_MATCH)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(|t| t.trim().trim_start_matches("W/").trim_matches('"'))
        .any(|t| t == "*" || t == etag)
}

/// Options for [`serve_file`].
pub struct ServeOptions<'a> {
    /// Entity tag (unquoted; quoted on the wire).
    pub etag: &'a str,
    /// `Content-Type`.
    pub content_type: &'a str,
    /// Content never changes for this URL (content-addressed).
    pub immutable: bool,
}

/// Streams `path` honouring conditional and range headers.
pub async fn serve_file(
    path: &Path,
    headers: &HeaderMap,
    opts: ServeOptions<'_>,
) -> ApiResult<Response> {
    let quoted = format!("\"{}\"", opts.etag);
    let etag_value = HeaderValue::from_str(&quoted).map_err(ApiError::internal)?;
    let cache = if opts.immutable {
        "private, max-age=31536000, immutable"
    } else {
        "private, no-cache"
    };

    if if_none_match(headers, opts.etag) {
        return Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(header::ETAG, etag_value)
            .header(header::CACHE_CONTROL, cache)
            .body(Body::empty())
            .map_err(ApiError::internal);
    }

    let mut file = match tokio::fs::File::open(path).await {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(ApiError::NotFound("blob"))
        }
        Err(e) => return Err(e.into()),
    };
    let len = file.metadata().await?.len();

    // `If-Range` with a different validator means "send everything".
    let range_allowed = headers
        .get(header::IF_RANGE)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.trim().trim_matches('"') == opts.etag)
        .unwrap_or(true);
    let outcome = match headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
        Some(r) if range_allowed => parse_range(r, len),
        _ => RangeOutcome::Full,
    };

    let builder = Response::builder()
        .header(header::ETAG, etag_value)
        .header(header::CACHE_CONTROL, cache)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_TYPE, opts.content_type);

    match outcome {
        RangeOutcome::Unsatisfiable => builder
            .status(StatusCode::RANGE_NOT_SATISFIABLE)
            .header(header::CONTENT_RANGE, format!("bytes */{len}"))
            .body(Body::empty())
            .map_err(ApiError::internal),
        RangeOutcome::Full => builder
            .status(StatusCode::OK)
            .header(header::CONTENT_LENGTH, len)
            .body(Body::from_stream(ReaderStream::new(file)))
            .map_err(ApiError::internal),
        RangeOutcome::Partial(r) => {
            file.seek(SeekFrom::Start(r.start)).await?;
            let count = r.end - r.start + 1;
            builder
                .status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_LENGTH, count)
                .header(
                    header::CONTENT_RANGE,
                    format!("bytes {}-{}/{len}", r.start, r.end),
                )
                .body(Body::from_stream(ReaderStream::new(file.take(count))))
                .map_err(ApiError::internal)
        }
    }
}

/// MIME type for common audio/instrument extensions.
pub fn content_type_for(ext: Option<&str>) -> &'static str {
    match ext {
        Some("wav") => "audio/wav",
        Some("aif" | "aiff") => "audio/aiff",
        Some("flac") => "audio/flac",
        Some("mp3") => "audio/mpeg",
        Some("ogg" | "oga") => "audio/ogg",
        Some("opus") => "audio/opus",
        Some("mid" | "midi") => "audio/midi",
        Some("json" | "ssinst") => "application/json",
        Some("sfz" | "dspreset" | "txt") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_range_should_handle_open_and_suffix_forms() {
        assert_eq!(
            parse_range("bytes=10-", 100),
            RangeOutcome::Partial(ByteRange { start: 10, end: 99 })
        );
        assert_eq!(
            parse_range("bytes=-10", 100),
            RangeOutcome::Partial(ByteRange { start: 90, end: 99 })
        );
        assert_eq!(parse_range("bytes=200-", 100), RangeOutcome::Unsatisfiable);
        assert_eq!(parse_range("bytes=0-1,4-5", 100), RangeOutcome::Full);
    }
}
