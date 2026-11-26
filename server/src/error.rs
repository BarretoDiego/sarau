//! API error type: every failure becomes `{"error": "<code>", "message": "..."}` with a fixed status.

use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::{json, Value};

/// Application error carried to the HTTP layer.
#[derive(Debug, thiserror::Error)]
pub enum ApiError {
    /// Missing, invalid or revoked device token.
    #[error("invalid or revoked device token")]
    Unauthorized,
    /// Authenticated, but the device role/scope does not allow this.
    #[error("{0}")]
    Forbidden(String),
    /// Resource does not exist (or is not visible to this device).
    #[error("{0} not found")]
    NotFound(&'static str),
    /// Malformed request.
    #[error("{1}")]
    BadRequest(&'static str, String),
    /// Request conflicts with current state; `extra` is merged into the body.
    #[error("{1}")]
    Conflict(&'static str, String, Value),
    /// Resource is locked by another device.
    #[error("{0}")]
    Locked(String, Value),
    /// Precondition header required (`If-Match`).
    #[error("{0}")]
    PreconditionRequired(String),
    /// Body too large.
    #[error("{0}")]
    PayloadTooLarge(String),
    /// Semantically invalid entity (hash mismatch, missing referenced blobs, ...).
    #[error("{1}")]
    Unprocessable(&'static str, String, Value),
    /// Capability not implemented in this server version.
    #[error("{1}")]
    NotImplemented(&'static str, String, Value),
    /// Unexpected internal failure (logged, not exposed).
    #[error("internal error: {0}")]
    Internal(String),
}

impl ApiError {
    /// Wraps any displayable error as an internal error.
    pub fn internal(e: impl std::fmt::Display) -> Self {
        Self::Internal(e.to_string())
    }
}

impl From<rusqlite::Error> for ApiError {
    fn from(e: rusqlite::Error) -> Self {
        Self::internal(e)
    }
}

impl From<std::io::Error> for ApiError {
    fn from(e: std::io::Error) -> Self {
        Self::internal(e)
    }
}

impl From<tokio::task::JoinError> for ApiError {
    fn from(e: tokio::task::JoinError) -> Self {
        Self::internal(e)
    }
}

impl From<serde_json::Error> for ApiError {
    fn from(e: serde_json::Error) -> Self {
        Self::internal(e)
    }
}

/// Builds a JSON response with `Cache-Control: no-store`.
pub fn json_response(status: StatusCode, body: &Value) -> Response {
    let mut resp = (status, axum::Json(body)).into_response();
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

fn merge(mut base: Value, extra: Value) -> Value {
    if let (Some(b), Value::Object(e)) = (base.as_object_mut(), extra) {
        for (k, v) in e {
            b.insert(k, v);
        }
    }
    base
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let msg = self.to_string();
        let (status, code, extra) = match self {
            Self::Unauthorized => (StatusCode::UNAUTHORIZED, "unauthorized", Value::Null),
            Self::Forbidden(_) => (StatusCode::FORBIDDEN, "forbidden", Value::Null),
            Self::NotFound(_) => (StatusCode::NOT_FOUND, "not_found", Value::Null),
            Self::BadRequest(c, _) => (StatusCode::BAD_REQUEST, c, Value::Null),
            Self::Conflict(c, _, x) => (StatusCode::CONFLICT, c, x),
            Self::Locked(_, x) => (StatusCode::LOCKED, "locked", x),
            Self::PreconditionRequired(_) => (
                StatusCode::PRECONDITION_REQUIRED,
                "precondition_required",
                Value::Null,
            ),
            Self::PayloadTooLarge(_) => (
                StatusCode::PAYLOAD_TOO_LARGE,
                "payload_too_large",
                Value::Null,
            ),
            Self::Unprocessable(c, _, x) => (StatusCode::UNPROCESSABLE_ENTITY, c, x),
            Self::NotImplemented(c, _, x) => (StatusCode::NOT_IMPLEMENTED, c, x),
            Self::Internal(ref detail) => {
                tracing::error!(error = %detail, "internal error");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_error",
                    Value::Null,
                )
            }
        };
        let message = if status == StatusCode::INTERNAL_SERVER_ERROR {
            "Internal server error.".to_string()
        } else {
            msg
        };
        json_response(
            status,
            &merge(json!({ "error": code, "message": message }), extra),
        )
    }
}

/// Result alias for handlers.
pub type ApiResult<T> = Result<T, ApiError>;
