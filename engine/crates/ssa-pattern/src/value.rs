//! Values carried by atoms and events.

use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};

/// A scalar: a number or a word (sound name like `"bd:3"`, note name like `"c#4"`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Scalar {
    /// A number (`0`, `-2`, `1.5`).
    Num(f64),
    /// A word.
    Str(String),
}

impl Scalar {
    /// Numeric value: the number itself, or a word that parses as a number.
    pub fn as_f64(&self) -> Option<f64> {
        match self {
            Scalar::Num(x) => Some(*x),
            Scalar::Str(s) => s.parse().ok(),
        }
    }

    /// The word, if this is one.
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Scalar::Str(s) => Some(s),
            Scalar::Num(_) => None,
        }
    }

    /// Truthiness used by `struct` masks: `0`, `"0"`, `"f"`, `"false"` and `"~"` are false.
    pub fn is_truthy(&self) -> bool {
        match self {
            Scalar::Num(x) => *x != 0.0,
            Scalar::Str(s) => !matches!(s.as_str(), "0" | "f" | "false" | "~" | ""),
        }
    }
}

impl From<f64> for Scalar {
    fn from(x: f64) -> Self {
        Scalar::Num(x)
    }
}

impl From<&str> for Scalar {
    fn from(s: &str) -> Self {
        Scalar::Str(s.to_owned())
    }
}

impl From<String> for Scalar {
    fn from(s: String) -> Self {
        Scalar::Str(s)
    }
}

impl fmt::Display for Scalar {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Scalar::Num(x) => write!(f, "{x}"),
            Scalar::Str(s) => f.write_str(s),
        }
    }
}

/// Event payload: control name → value.
///
/// Keys produced by the engine:
/// - `"value"`: the raw atom of a bare pattern (no control applied yet);
/// - `"s"` (+ `"n"` from `name:index`), `"note"` (MIDI number), `"gain"`, `"pan"`, … from controls;
/// - `"out"` (`"pads"` | `"inst"` | `"track"`) and `"outId"` from `output` nodes.
pub type ValueMap = BTreeMap<String, Scalar>;

/// Byte range `[start, end)` in the source string an atom came from.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Span {
    /// First byte.
    pub start: usize,
    /// One past the last byte.
    pub end: usize,
}

impl Span {
    /// Builds a span.
    pub const fn new(start: usize, end: usize) -> Self {
        Span { start, end }
    }
}

/// Converts a note name to a MIDI number, with `c4 = 60` (so `c3 = 48`, the
/// Strudel/Tidal convention). Syntax: letter `a`–`g`, any number of accidentals
/// (`#`/`s` sharp, `b`/`f` flat), optional integer octave (default 3).
///
/// ```
/// use ssa_pattern::note_to_midi;
/// assert_eq!(note_to_midi("c3"), Some(48.0));
/// assert_eq!(note_to_midi("c#4"), Some(61.0));
/// assert_eq!(note_to_midi("eb2"), Some(39.0));
/// assert_eq!(note_to_midi("bd"), None);
/// ```
pub fn note_to_midi(name: &str) -> Option<f64> {
    let lower = name.to_ascii_lowercase();
    let mut chars = lower.chars().peekable();
    let pc: i64 = match chars.next()? {
        'c' => 0,
        'd' => 2,
        'e' => 4,
        'f' => 5,
        'g' => 7,
        'a' => 9,
        'b' => 11,
        _ => return None,
    };
    let mut acc = 0i64;
    while let Some(&c) = chars.peek() {
        match c {
            '#' | 's' => acc += 1,
            'b' | 'f' => acc -= 1,
            _ => break,
        }
        chars.next();
    }
    let rest: String = chars.collect();
    let octave: i64 = if rest.is_empty() {
        3
    } else {
        rest.parse().ok()?
    };
    Some((12 * (octave + 1) + pc + acc) as f64)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::float_cmp)]
    use super::*;

    #[test]
    fn note_names() {
        assert_eq!(note_to_midi("c3"), Some(48.0));
        assert_eq!(note_to_midi("e3"), Some(52.0));
        assert_eq!(note_to_midi("g3"), Some(55.0));
        assert_eq!(note_to_midi("C4"), Some(60.0));
        assert_eq!(note_to_midi("a4"), Some(69.0));
        assert_eq!(note_to_midi("bb3"), Some(58.0));
        assert_eq!(note_to_midi("e"), Some(52.0));
        assert_eq!(note_to_midi("hh"), None);
        assert_eq!(note_to_midi("cp"), None);
    }

    #[test]
    fn truthiness() {
        assert!(Scalar::from("x").is_truthy());
        assert!(!Scalar::from("0").is_truthy());
        assert!(!Scalar::Num(0.0).is_truthy());
        assert!(Scalar::Num(1.0).is_truthy());
    }
}
