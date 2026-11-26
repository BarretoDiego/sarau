//! Pattern engine of Sarau's live-coding mode ("Modo Código", `docs/creative/codigo.md`).
//!
//! Strudel/TidalCycles-style cycle patterns, implemented from their public
//! semantics (no code from either project):
//!
//! - [`Fraction`]: exact rational time, in cycles;
//! - [`Pattern`]: the canonical tree shared by the code editor and the node
//!   editor, serialised as `{ "schema": 1, "root": … }` ([`to_json`], [`from_json`]);
//! - [`parse_mini`] / [`print_mini`]: mini-notation (`"bd*2 [~ sd] <hh hh*2>"`);
//! - [`query()`] / [`onsets`]: events (haps) in a span of cycles;
//! - [`print_code`]: AST → Strudel-style code;
//! - [`Scheduler`]: onsets → exact sample frames, window by window.
//!
//! The crate is pure (no threads, no engine dependency): the glue in
//! `ssa-ffi`/`ssa-core` turns [`ScheduledEvent`]s into engine commands.
//!
//! ```
//! use ssa_pattern::{Fraction, onsets, parse_mini};
//!
//! let pat = parse_mini("bd*2 [~ sd]").unwrap();
//! let haps = onsets(&pat, Fraction::ZERO, Fraction::ONE);
//! let starts: Vec<String> = haps.iter().map(|h| h.onset().to_string()).collect();
//! assert_eq!(starts, ["0", "1/4", "3/4"]);
//! ```

pub mod ast;
pub mod fraction;
pub mod mini;
pub mod print;
pub mod query;
pub mod scheduler;
pub mod value;

pub use ast::{
    DocError, Document, OutputTarget, Param, Pattern, SCHEMA_VERSION, from_json, to_json,
};
pub use fraction::Fraction;
pub use mini::{ParseError, is_mini, parse_mini, print_mini};
pub use print::print_code;
pub use query::{Hap, TimeSpan, bjorklund, onsets, query, rand_at};
pub use scheduler::{Quantize, ScheduledEvent, Scheduler};
pub use value::{Scalar, Span, ValueMap, note_to_midi};
