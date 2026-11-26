//! The pattern tree (AST) and its versioned JSON document.
//!
//! The AST is canonical: the code editor and the node editor both edit it, it is
//! what gets saved in a project, and [`crate::query()`] interprets it directly.
//!
//! JSON shape: every node is an object with a camelCase `"type"` tag, an optional
//! stable `"id"` (for the node editor) and its fields, e.g.
//! `{"type":"fast","factor":2,"child":{"type":"atom","value":"bd"}}`.
//! Unknown fields are ignored. A whole document is `{"schema":1,"root":<node>}`.

use serde::{Deserialize, Serialize};

use crate::value::{Scalar, Span};

/// Current JSON schema version.
pub const SCHEMA_VERSION: u32 = 1;

/// A parameter: a plain number, or a pattern of numbers (Tidal's patterned
/// arguments, e.g. `fast("<2 3>")`). Serialised untagged: `2` or a node object.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Param {
    /// A constant.
    Number(f64),
    /// A pattern whose numeric values are used per event (inner join).
    Pattern(Box<Pattern>),
}

impl Default for Param {
    fn default() -> Self {
        Param::Number(0.0)
    }
}

impl From<f64> for Param {
    fn from(x: f64) -> Self {
        Param::Number(x)
    }
}

impl From<Pattern> for Param {
    fn from(p: Pattern) -> Self {
        Param::Pattern(Box::new(p))
    }
}

/// Where the events of a pattern go in the engine.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum OutputTarget {
    /// The pads of the Pads mode, `bank` index.
    Pads {
        /// Pad bank.
        bank: u32,
    },
    /// An instrument of the Acervo.
    Inst {
        /// Instrument id.
        id: String,
    },
    /// A track of the Studio (recording).
    Track {
        /// Track name.
        name: String,
    },
}

/// A node of the pattern tree.
///
/// `id` is an optional stable identifier for the node editor; it never affects
/// the events.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Pattern {
    /// No events.
    Silence {
        /// Node id.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
    },
    /// One event per cycle carrying `value` (Tidal's `pure`).
    Atom {
        /// Node id.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        /// Sound (`"bd:3"`), note name (`"c#4"`) or number.
        value: Scalar,
        /// Source location, when parsed from mini-notation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        span: Option<Span>,
    },
    /// Children squeezed into one cycle, proportionally to `weights` (fastcat / timecat).
    Seq {
        /// Node id.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        /// Steps.
        children: Vec<Pattern>,
        /// Relative step lengths (`@n`); all 1 when absent.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        weights: Option<Vec<f64>>,
    },
    /// Children played at the same time.
    Stack {
        /// Node id.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        /// Layers.
        children: Vec<Pattern>,
    },
    /// One child per cycle, in turn (`<a b c>`); each child keeps its own cycle count.
    /// With `weights`, a child lasts `weight` cycles.
    Slowcat {
        /// Node id.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        /// Alternatives.
        children: Vec<Pattern>,
        /// Cycles per child; all 1 when absent.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        weights: Option<Vec<f64>>,
    },
    /// Speeds the child up by `factor`.
    Fast {
        /// Node id.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        /// Speed factor.
        factor: Param,
        /// Input.
        child: Box<Pattern>,
    },
    /// Slows the child down by `factor`.
    Slow {
        /// Node id.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        /// Slow-down factor.
        factor: Param,
        /// Input.
        child: Box<Pattern>,
    },
    /// Shifts the child earlier by `amount` cycles.
    Early {
        /// Node id.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        /// Shift in cycles.
        amount: Param,
        /// Input.
        child: Box<Pattern>,
    },
    /// Shifts the child later by `amount` cycles.
    Late {
        /// Node id.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        /// Shift in cycles.
        amount: Param,
        /// Input.
        child: Box<Pattern>,
    },
    /// Reverses each cycle.
    Rev {
        /// Node id.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        /// Input.
        child: Box<Pattern>,
    },
    /// Repeats each event `n` times inside its own duration.
    Ply {
        /// Node id.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        /// Repetitions.
        n: Param,
        /// Input.
        child: Box<Pattern>,
    },
    /// Euclidean rhythm (Bjorklund) used as structure; values are sampled from `child`.
    Euclid {
        /// Node id.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        /// Onsets per cycle (negative inverts the rhythm).
        pulses: Param,
        /// Steps per cycle.
        steps: Param,
        /// Left rotation in steps (Tidal convention).
        #[serde(default)]
        rotation: Param,
        /// Input.
        child: Box<Pattern>,
    },
    /// Drops events with probability `amount`, deterministically (see [`crate::query::rand_at`]).
    DegradeBy {
        /// Node id.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        /// Drop probability in `[0, 1]`.
        amount: Param,
        /// Random stream; `None` means 0.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        seed: Option<u64>,
        /// Input.
        child: Box<Pattern>,
    },
    /// Applies `transform` on cycles where `cycle % n == 0`.
    Every {
        /// Node id.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        /// Period in cycles.
        n: Param,
        /// A [`Pattern::Fn`] node.
        transform: Box<Pattern>,
        /// Input.
        child: Box<Pattern>,
    },
    /// `stack(child, transform(child.late(amount)))`.
    Off {
        /// Node id.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        /// Shift in cycles.
        amount: Param,
        /// A [`Pattern::Fn`] node.
        transform: Box<Pattern>,
        /// Input.
        child: Box<Pattern>,
    },
    /// Structure from `mask` (truthy events), values from `child`.
    Struct {
        /// Node id.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        /// Boolean-ish pattern (`"t ~ t t"`, `"1 0 1"`).
        mask: Box<Pattern>,
        /// Input.
        child: Box<Pattern>,
    },
    /// Sets a control (`s`, `note`, `n`, `gain`, `pan`, `speed`, `begin`, `end`,
    /// `cut`, `bank`, `lpf`, `hpf`, `room`, … any name).
    ///
    /// Without `child` it is a source (`s("bd sd")`): the value pattern gives the
    /// structure. With `child`, the structure comes from the child and the value
    /// is sampled from `value` (Tidal `#` / Strudel `.gain(...)`).
    Control {
        /// Node id.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        /// Control name.
        name: String,
        /// Value or value pattern.
        value: Param,
        /// Structure, if any.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        child: Option<Box<Pattern>>,
    },
    /// Routes the child's events to a target.
    Output {
        /// Node id.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        /// Destination.
        target: OutputTarget,
        /// Input.
        child: Box<Pattern>,
    },
    /// A unary transform `x => body`, whose input is the [`Pattern::Arg`] hole inside `body`.
    Fn {
        /// Node id.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
        /// Body containing `arg` holes.
        body: Box<Pattern>,
    },
    /// The input hole of the innermost enclosing [`Pattern::Fn`].
    Arg {
        /// Node id.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        id: Option<String>,
    },
}

/// A saved pattern: `{ "schema": 1, "root": <node> }`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Document {
    /// Schema version, [`SCHEMA_VERSION`].
    pub schema: u32,
    /// The pattern.
    pub root: Pattern,
}

/// Errors reading a JSON document.
#[derive(Debug, thiserror::Error)]
pub enum DocError {
    /// Malformed JSON or unknown node type.
    #[error("invalid pattern document: {0}")]
    Json(#[from] serde_json::Error),
    /// A schema newer (or older) than this crate understands.
    #[error("unsupported pattern schema {0} (expected {SCHEMA_VERSION})")]
    UnsupportedSchema(u32),
}

/// Serialises `root` as a versioned document.
pub fn to_json(root: &Pattern) -> Result<String, DocError> {
    let doc = Document {
        schema: SCHEMA_VERSION,
        root: root.clone(),
    };
    Ok(serde_json::to_string(&doc)?)
}

/// Reads a versioned document.
pub fn from_json(json: &str) -> Result<Pattern, DocError> {
    let doc: Document = serde_json::from_str(json)?;
    if doc.schema != SCHEMA_VERSION {
        return Err(DocError::UnsupportedSchema(doc.schema));
    }
    Ok(doc.root)
}

/// Builders (mainly for tests and Rust callers; the app builds JSON).
impl Pattern {
    /// No events.
    pub fn silence() -> Self {
        Pattern::Silence { id: None }
    }

    /// One event per cycle.
    pub fn atom(value: impl Into<Scalar>) -> Self {
        Pattern::Atom {
            id: None,
            value: value.into(),
            span: None,
        }
    }

    /// Equal-length steps in one cycle.
    pub fn seq(children: Vec<Pattern>) -> Self {
        Pattern::Seq {
            id: None,
            children,
            weights: None,
        }
    }

    /// Layers.
    pub fn stack(children: Vec<Pattern>) -> Self {
        Pattern::Stack { id: None, children }
    }

    /// One child per cycle.
    pub fn slowcat(children: Vec<Pattern>) -> Self {
        Pattern::Slowcat {
            id: None,
            children,
            weights: None,
        }
    }

    /// The `arg` hole.
    pub fn arg() -> Self {
        Pattern::Arg { id: None }
    }

    /// A unary transform.
    pub fn func(body: Pattern) -> Self {
        Pattern::Fn {
            id: None,
            body: Box::new(body),
        }
    }

    /// A control source (`s("bd")`, `note("c3")`).
    pub fn source(name: &str, value: impl Into<Param>) -> Self {
        Pattern::Control {
            id: None,
            name: name.to_owned(),
            value: value.into(),
            child: None,
        }
    }

    /// `.fast(factor)`.
    pub fn fast(self, factor: impl Into<Param>) -> Self {
        Pattern::Fast {
            id: None,
            factor: factor.into(),
            child: Box::new(self),
        }
    }

    /// `.slow(factor)`.
    pub fn slow(self, factor: impl Into<Param>) -> Self {
        Pattern::Slow {
            id: None,
            factor: factor.into(),
            child: Box::new(self),
        }
    }

    /// `.early(amount)`.
    pub fn early(self, amount: impl Into<Param>) -> Self {
        Pattern::Early {
            id: None,
            amount: amount.into(),
            child: Box::new(self),
        }
    }

    /// `.late(amount)`.
    pub fn late(self, amount: impl Into<Param>) -> Self {
        Pattern::Late {
            id: None,
            amount: amount.into(),
            child: Box::new(self),
        }
    }

    /// `.rev()`.
    pub fn rev(self) -> Self {
        Pattern::Rev {
            id: None,
            child: Box::new(self),
        }
    }

    /// `.ply(n)`.
    pub fn ply(self, n: impl Into<Param>) -> Self {
        Pattern::Ply {
            id: None,
            n: n.into(),
            child: Box::new(self),
        }
    }

    /// `.euclidRot(pulses, steps, rotation)`.
    pub fn euclid(
        self,
        pulses: impl Into<Param>,
        steps: impl Into<Param>,
        rotation: impl Into<Param>,
    ) -> Self {
        Pattern::Euclid {
            id: None,
            pulses: pulses.into(),
            steps: steps.into(),
            rotation: rotation.into(),
            child: Box::new(self),
        }
    }

    /// `.degradeBy(amount)` with a seed.
    pub fn degrade_by(self, amount: impl Into<Param>, seed: Option<u64>) -> Self {
        Pattern::DegradeBy {
            id: None,
            amount: amount.into(),
            seed,
            child: Box::new(self),
        }
    }

    /// `.every(n, transform)`; `transform` should be a [`Pattern::Fn`].
    pub fn every(self, n: impl Into<Param>, transform: Pattern) -> Self {
        Pattern::Every {
            id: None,
            n: n.into(),
            transform: Box::new(transform),
            child: Box::new(self),
        }
    }

    /// `.off(amount, transform)`; `transform` should be a [`Pattern::Fn`].
    pub fn off(self, amount: impl Into<Param>, transform: Pattern) -> Self {
        Pattern::Off {
            id: None,
            amount: amount.into(),
            transform: Box::new(transform),
            child: Box::new(self),
        }
    }

    /// `.struct(mask)`.
    pub fn structure(self, mask: Pattern) -> Self {
        Pattern::Struct {
            id: None,
            mask: Box::new(mask),
            child: Box::new(self),
        }
    }

    /// `.name(value)`, e.g. `.control("gain", 0.8)`.
    pub fn control(self, name: &str, value: impl Into<Param>) -> Self {
        Pattern::Control {
            id: None,
            name: name.to_owned(),
            value: value.into(),
            child: Some(Box::new(self)),
        }
    }

    /// `.pads(bank)` / `.inst(id)` / `.track(name)`.
    pub fn output(self, target: OutputTarget) -> Self {
        Pattern::Output {
            id: None,
            target,
            child: Box::new(self),
        }
    }

    /// The node id.
    pub fn id(&self) -> Option<&str> {
        match self {
            Pattern::Silence { id }
            | Pattern::Atom { id, .. }
            | Pattern::Seq { id, .. }
            | Pattern::Stack { id, .. }
            | Pattern::Slowcat { id, .. }
            | Pattern::Fast { id, .. }
            | Pattern::Slow { id, .. }
            | Pattern::Early { id, .. }
            | Pattern::Late { id, .. }
            | Pattern::Rev { id, .. }
            | Pattern::Ply { id, .. }
            | Pattern::Euclid { id, .. }
            | Pattern::DegradeBy { id, .. }
            | Pattern::Every { id, .. }
            | Pattern::Off { id, .. }
            | Pattern::Struct { id, .. }
            | Pattern::Control { id, .. }
            | Pattern::Output { id, .. }
            | Pattern::Fn { id, .. }
            | Pattern::Arg { id } => id.as_deref(),
        }
    }

    /// Sets the node id.
    pub fn with_id(mut self, new_id: impl Into<String>) -> Self {
        match &mut self {
            Pattern::Silence { id }
            | Pattern::Atom { id, .. }
            | Pattern::Seq { id, .. }
            | Pattern::Stack { id, .. }
            | Pattern::Slowcat { id, .. }
            | Pattern::Fast { id, .. }
            | Pattern::Slow { id, .. }
            | Pattern::Early { id, .. }
            | Pattern::Late { id, .. }
            | Pattern::Rev { id, .. }
            | Pattern::Ply { id, .. }
            | Pattern::Euclid { id, .. }
            | Pattern::DegradeBy { id, .. }
            | Pattern::Every { id, .. }
            | Pattern::Off { id, .. }
            | Pattern::Struct { id, .. }
            | Pattern::Control { id, .. }
            | Pattern::Output { id, .. }
            | Pattern::Fn { id, .. }
            | Pattern::Arg { id } => *id = Some(new_id.into()),
        }
        self
    }

    /// Visits every direct sub-pattern (children, transforms, masks and patterned params).
    pub fn for_each_child_mut(&mut self, f: &mut dyn FnMut(&mut Pattern)) {
        fn param(p: &mut Param, f: &mut dyn FnMut(&mut Pattern)) {
            if let Param::Pattern(p) = p {
                f(p);
            }
        }
        match self {
            Pattern::Silence { .. } | Pattern::Atom { .. } | Pattern::Arg { .. } => {}
            Pattern::Seq { children, .. }
            | Pattern::Stack { children, .. }
            | Pattern::Slowcat { children, .. } => children.iter_mut().for_each(&mut *f),
            Pattern::Fast { factor, child, .. } | Pattern::Slow { factor, child, .. } => {
                param(factor, f);
                f(child);
            }
            Pattern::Early { amount, child, .. }
            | Pattern::Late { amount, child, .. }
            | Pattern::DegradeBy { amount, child, .. } => {
                param(amount, f);
                f(child);
            }
            Pattern::Rev { child, .. } | Pattern::Output { child, .. } => f(child),
            Pattern::Ply { n, child, .. } => {
                param(n, f);
                f(child);
            }
            Pattern::Euclid {
                pulses,
                steps,
                rotation,
                child,
                ..
            } => {
                param(pulses, f);
                param(steps, f);
                param(rotation, f);
                f(child);
            }
            Pattern::Every {
                n,
                transform,
                child,
                ..
            } => {
                param(n, f);
                f(transform);
                f(child);
            }
            Pattern::Off {
                amount,
                transform,
                child,
                ..
            } => {
                param(amount, f);
                f(transform);
                f(child);
            }
            Pattern::Struct { mask, child, .. } => {
                f(mask);
                f(child);
            }
            Pattern::Control { value, child, .. } => {
                param(value, f);
                if let Some(c) = child {
                    f(c);
                }
            }
            Pattern::Fn { body, .. } => f(body),
        }
    }

    /// Removes source spans from the whole tree (for structural comparisons).
    pub fn strip_spans(&mut self) {
        if let Pattern::Atom { span, .. } = self {
            *span = None;
        }
        self.for_each_child_mut(&mut |c| c.strip_spans());
    }

    /// A copy without source spans.
    pub fn without_spans(&self) -> Self {
        let mut p = self.clone();
        p.strip_spans();
        p
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    fn sample() -> Pattern {
        Pattern::source("s", Pattern::atom("bd").fast(2.0))
            .every(
                Pattern::slowcat(vec![Pattern::atom(2.0), Pattern::atom(3.0)]),
                Pattern::func(Pattern::arg().rev()),
            )
            .off(0.25, Pattern::func(Pattern::arg().control("gain", 0.5)))
            .euclid(3.0, 8.0, 2.0)
            .degrade_by(0.3, Some(7))
            .output(OutputTarget::Pads { bank: 1 })
            .with_id("out-1")
    }

    #[test]
    fn json_round_trip() {
        let p = sample();
        let json = to_json(&p).unwrap();
        assert!(json.starts_with("{\"schema\":1,"));
        assert!(json.contains("\"type\":\"degradeBy\""));
        assert!(json.contains("\"id\":\"out-1\""));
        assert_eq!(from_json(&json).unwrap(), p);
    }

    #[test]
    fn reads_hand_written_document_and_ignores_unknown_fields() {
        let json = r#"{
            "schema": 1,
            "root": {
                "type": "control", "name": "gain", "id": "g",
                "value": {"type": "slowcat", "children": [{"type":"atom","value":0.8},{"type":"atom","value":1}]},
                "child": {"type": "fast", "factor": 2, "editorX": 120,
                          "child": {"type": "atom", "value": "bd:3", "span": {"start": 0, "end": 4}}}
            }
        }"#;
        let p = from_json(json).unwrap();
        assert_eq!(p.id(), Some("g"));
        let Pattern::Control { child: Some(c), .. } = &p else {
            panic!("expected control")
        };
        assert!(matches!(**c, Pattern::Fast { factor: Param::Number(f), .. } if f == 2.0));
    }

    #[test]
    fn rejects_other_schema() {
        let err = from_json(r#"{"schema":2,"root":{"type":"silence"}}"#).unwrap_err();
        assert!(matches!(err, DocError::UnsupportedSchema(2)));
        assert!(from_json(r#"{"schema":1,"root":{"type":"nope"}}"#).is_err());
    }

    #[test]
    fn output_targets_are_tagged_by_kind() {
        let p = Pattern::atom("x").output(OutputTarget::Inst {
            id: "violao".into(),
        });
        let json = to_json(&p).unwrap();
        assert!(json.contains(r#""target":{"kind":"inst","id":"violao"}"#));
        assert_eq!(from_json(&json).unwrap(), p);
    }

    #[test]
    fn strip_spans_reaches_params() {
        let mut p = Pattern::Atom {
            id: None,
            value: "a".into(),
            span: Some(Span::new(0, 1)),
        }
        .fast(Pattern::Atom {
            id: None,
            value: 2.0.into(),
            span: Some(Span::new(2, 3)),
        });
        p.strip_spans();
        assert_eq!(p, Pattern::atom("a").fast(Pattern::atom(2.0)));
    }
}
