//! Status codes, the per-thread last error message and the panic guard.

use std::cell::RefCell;
use std::panic::{AssertUnwindSafe, catch_unwind};

/// Success (or, for load calls, a non-negative job id).
pub const SSA_OK: i32 = 0;
/// A required pointer argument was null.
pub const SSA_ERR_NULL: i32 = -1;
/// An argument is out of range (deck, pad, slot, non-finite number, bad routing…).
pub const SSA_ERR_INVALID_ARGUMENT: i32 = -2;
/// The JSON command could not be parsed (message in [`ssa_last_error`](crate::ssa_last_error)).
pub const SSA_ERR_INVALID_JSON: i32 = -3;
/// The command queue to the audio thread is full; retry on the next frame.
pub const SSA_ERR_QUEUE_FULL: i32 = -4;
/// Opening or running the audio device failed.
pub const SSA_ERR_DEVICE: i32 = -5;
/// The output is not running.
pub const SSA_ERR_NOT_RUNNING: i32 = -6;
/// The output is already running.
pub const SSA_ERR_ALREADY_RUNNING: i32 = -7;
/// A Rust panic was caught at the FFI boundary (bug; the engine may be unusable).
pub const SSA_ERR_PANIC: i32 = -8;
/// Decoding a media file failed.
pub const SSA_ERR_MEDIA: i32 = -9;
/// The realtime engine is owned by a running (or still stopping) device stream.
pub const SSA_ERR_BUSY: i32 = -10;
/// The caller's buffer is too small for the next item.
pub const SSA_ERR_BUFFER_TOO_SMALL: i32 = -11;
/// A string argument is not valid UTF-8.
pub const SSA_ERR_UTF8: i32 = -12;

/// Error crossing the boundary: a status code plus a human-readable message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct FfiError {
    pub(crate) code: i32,
    pub(crate) message: String,
}

impl FfiError {
    pub(crate) fn new(code: i32, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub(crate) fn null(what: &str) -> Self {
        Self::new(SSA_ERR_NULL, format!("{what} is null"))
    }

    pub(crate) fn invalid(message: impl Into<String>) -> Self {
        Self::new(SSA_ERR_INVALID_ARGUMENT, message)
    }
}

pub(crate) type FfiResult<T> = Result<T, FfiError>;

thread_local! {
    static LAST_ERROR: RefCell<String> = const { RefCell::new(String::new()) };
}

pub(crate) fn set_last_error(message: &str) {
    LAST_ERROR.with(|e| {
        let mut e = e.borrow_mut();
        e.clear();
        e.push_str(message);
    });
}

pub(crate) fn clear_last_error() {
    LAST_ERROR.with(|e| e.borrow_mut().clear());
}

pub(crate) fn with_last_error<R>(f: impl FnOnce(&str) -> R) -> R {
    LAST_ERROR.with(|e| f(&e.borrow()))
}

fn panic_message(payload: &(dyn std::any::Any + Send)) -> String {
    payload
        .downcast_ref::<&str>()
        .map(|s| (*s).to_owned())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "unknown panic".to_owned())
}

/// Runs `f`, converting errors and panics into a status code (and the last error message).
pub(crate) fn guard(f: impl FnOnce() -> FfiResult<i32>) -> i32 {
    match catch_unwind(AssertUnwindSafe(f)) {
        Ok(Ok(code)) => {
            clear_last_error();
            code
        }
        Ok(Err(e)) => {
            set_last_error(&e.message);
            e.code
        }
        Err(payload) => {
            set_last_error(&format!("panic in ssa-ffi: {}", panic_message(&*payload)));
            SSA_ERR_PANIC
        }
    }
}

/// Like [`guard`] for calls returning a value; `fallback` is returned on error or panic.
pub(crate) fn guard_value<T>(fallback: T, f: impl FnOnce() -> FfiResult<T>) -> T {
    match catch_unwind(AssertUnwindSafe(f)) {
        Ok(Ok(v)) => {
            clear_last_error();
            v
        }
        Ok(Err(e)) => {
            set_last_error(&e.message);
            fallback
        }
        Err(payload) => {
            set_last_error(&format!("panic in ssa-ffi: {}", panic_message(&*payload)));
            fallback
        }
    }
}
