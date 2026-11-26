//! Querying a pattern: which events (haps) happen in a span of cycles.
//!
//! The semantics follow TidalCycles/Strudel's cycle algebra (implemented from
//! their public documentation and papers, not their source):
//!
//! - a **hap** has a `whole` (the event's full extent) and a `part` (the slice
//!   of it that falls inside the query); only the fragment whose `part` starts
//!   where its `whole` starts is a trigger ([`Hap::has_onset`], [`onsets`]);
//! - querying `[a, c)` gives the same triggers as querying `[a, b)` and `[b, c)`,
//!   which is what lets the scheduler work in arbitrary windows.

use crate::ast::{OutputTarget, Param, Pattern};
use crate::fraction::Fraction;
use crate::value::{Scalar, Span, ValueMap, note_to_midi};

/// A half-open span of time `[begin, end)` in cycles.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct TimeSpan {
    /// Start (inclusive).
    pub begin: Fraction,
    /// End (exclusive).
    pub end: Fraction,
}

impl TimeSpan {
    /// Builds a span.
    pub const fn new(begin: Fraction, end: Fraction) -> Self {
        TimeSpan { begin, end }
    }

    /// `end - begin`.
    pub fn duration(&self) -> Fraction {
        self.end - self.begin
    }

    fn is_zero_width(&self) -> bool {
        self.begin == self.end
    }

    /// Intersection. Empty results are `None`, except a zero-width span lying
    /// inside the other span (zero-width queries sample a point in time).
    pub fn intersect(&self, other: &TimeSpan) -> Option<TimeSpan> {
        let b = self.begin.max(other.begin);
        let e = self.end.min(other.end);
        if b < e {
            return Some(TimeSpan::new(b, e));
        }
        if b == e {
            let inside = |s: &TimeSpan| s.begin <= b && (b < s.end || s.is_zero_width());
            if (self.is_zero_width() || other.is_zero_width()) && inside(self) && inside(other) {
                return Some(TimeSpan::new(b, e));
            }
        }
        None
    }

    /// Splits the span at cycle boundaries. A zero-width span is returned as is.
    pub fn cycles(&self) -> Vec<TimeSpan> {
        if self.begin >= self.end {
            return if self.begin == self.end {
                vec![*self]
            } else {
                Vec::new()
            };
        }
        let mut out = Vec::new();
        let mut b = self.begin;
        while b < self.end {
            let next = b.next_sam().min(self.end);
            out.push(TimeSpan::new(b, next));
            b = next;
        }
        out
    }

    fn map(&self, f: &dyn Fn(Fraction) -> Fraction) -> TimeSpan {
        TimeSpan::new(f(self.begin), f(self.end))
    }
}

/// An event fragment.
#[derive(Clone, Debug, PartialEq)]
pub struct Hap {
    /// The whole event; `None` for continuous values (not produced yet).
    pub whole: Option<TimeSpan>,
    /// The fragment inside the query span.
    pub part: TimeSpan,
    /// Payload.
    pub value: ValueMap,
    /// Source locations of the atoms that produced this event (for highlighting).
    pub locations: Vec<Span>,
    /// Ids of the nodes (with an `id`) that produced this event, innermost first
    /// (for highlighting in the node editor).
    pub node_ids: Vec<String>,
}

impl Hap {
    /// `whole`, or `part` when there is no whole.
    pub fn whole_or_part(&self) -> TimeSpan {
        self.whole.unwrap_or(self.part)
    }

    /// `true` when this fragment contains the event's start (a trigger).
    pub fn has_onset(&self) -> bool {
        self.whole.is_some_and(|w| w.begin == self.part.begin)
    }

    /// Onset time (start of `whole`, or of `part`).
    pub fn onset(&self) -> Fraction {
        self.whole_or_part().begin
    }

    fn map_time(mut self, f: &dyn Fn(Fraction) -> Fraction) -> Hap {
        self.whole = self.whole.map(|w| w.map(f));
        self.part = self.part.map(f);
        self
    }
}

/// All hap fragments of `pattern` intersecting `[begin, end)` (unordered).
pub fn query(pattern: &Pattern, begin: Fraction, end: Fraction) -> Vec<Hap> {
    q(pattern, TimeSpan::new(begin, end), None)
}

/// Triggers of `pattern` whose onset lies in `[begin, end)`, sorted by onset.
pub fn onsets(pattern: &Pattern, begin: Fraction, end: Fraction) -> Vec<Hap> {
    let mut haps: Vec<Hap> = query(pattern, begin, end)
        .into_iter()
        .filter(Hap::has_onset)
        .collect();
    haps.sort_by(|a, b| {
        a.onset()
            .cmp(&b.onset())
            .then_with(|| a.part.end.cmp(&b.part.end))
    });
    haps
}

/// Deterministic random number in `[0, 1)` for stream `seed` at time `t`.
///
/// RNG: the seed and the exact rational time (`num`, `den`) are mixed with odd
/// 64-bit constants and passed twice through the SplitMix64 finaliser; the top
/// 53 bits become the mantissa. Because it depends only on `(seed, t)`, every
/// device and the offline render make the same choices, and an event keeps its
/// fate no matter how the timeline is cut into query windows. The values are
/// **not** the same as Strudel's/Tidal's `rand`.
pub fn rand_at(seed: u64, t: Fraction) -> f64 {
    fn mix(mut z: u64) -> u64 {
        z = z.wrapping_add(0x9E37_79B9_7F4A_7C15);
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    let x = mix(seed)
        ^ mix((t.num() as u64).wrapping_mul(0xD6E8_FEB8_6659_FD93))
        ^ (t.den() as u64).wrapping_mul(0xA076_1D64_78BD_642F);
    (mix(x) >> 11) as f64 / (1u64 << 53) as f64
}

/// Bjorklund's algorithm with Tidal's step order, e.g. `(3,8)` → `x..x..x.`.
pub fn bjorklund(pulses: usize, steps: usize) -> Vec<bool> {
    if steps == 0 {
        return Vec::new();
    }
    let pulses = pulses.min(steps);
    let mut xs: Vec<Vec<bool>> = vec![vec![true]; pulses];
    let mut ys: Vec<Vec<bool>> = vec![vec![false]; steps - pulses];
    let (mut i, mut j) = (pulses, steps - pulses);
    while i.min(j) > 1 {
        if i > j {
            // left: pair the first j xs with the ys; remaining xs become the new ys.
            let rest = xs.split_off(j);
            for (x, y) in xs.iter_mut().zip(ys.drain(..)) {
                x.extend(y);
            }
            ys = rest;
            (i, j) = (j, i - j);
        } else {
            // right: pair every x with one y; leftover ys stay.
            let rest = ys.split_off(i);
            for (x, y) in xs.iter_mut().zip(ys.drain(..)) {
                x.extend(y);
            }
            ys = rest;
            j -= i;
        }
    }
    xs.into_iter().chain(ys).flatten().collect()
}

type ArgFn<'a> = &'a dyn Fn(TimeSpan) -> Vec<Hap>;

fn frac(x: f64) -> Fraction {
    Fraction::from_f64(x).unwrap_or(Fraction::ZERO)
}

fn raw(value: &Scalar) -> ValueMap {
    let mut m = ValueMap::new();
    m.insert("value".to_owned(), value.clone());
    m
}

/// Numeric value of a parameter hap.
fn numeric(value: &ValueMap) -> Option<f64> {
    if let Some(v) = value.get("value") {
        return v.as_f64().or_else(|| v.as_str().and_then(note_to_midi));
    }
    value.values().find_map(Scalar::as_f64)
}

fn q(p: &Pattern, span: TimeSpan, arg: Option<ArgFn<'_>>) -> Vec<Hap> {
    let mut haps = q_node(p, span, arg);
    if let Some(id) = p.id() {
        for h in &mut haps {
            if h.node_ids.last().map(String::as_str) != Some(id) {
                h.node_ids.push(id.to_owned());
            }
        }
    }
    haps
}

fn q_node(p: &Pattern, span: TimeSpan, arg: Option<ArgFn<'_>>) -> Vec<Hap> {
    match p {
        Pattern::Silence { .. } => Vec::new(),
        Pattern::Atom {
            value, span: loc, ..
        } => pure(&raw(value), loc.iter().copied().collect(), span),
        Pattern::Seq {
            children, weights, ..
        } => timecat(children, weights.as_deref(), span, arg),
        Pattern::Stack { children, .. } => children.iter().flat_map(|c| q(c, span, arg)).collect(),
        Pattern::Slowcat {
            children, weights, ..
        } => match weights {
            Some(w) if w.iter().any(|x| *x != 1.0) => {
                let total: Fraction = w
                    .iter()
                    .map(|x| frac(*x))
                    .filter(|x| *x > Fraction::ZERO)
                    .fold(Fraction::ZERO, |a, b| a + b);
                fast(Fraction::ONE / total, span, &|s| {
                    timecat(children, Some(w), s, arg)
                })
            }
            _ => slowcat(children, span, arg),
        },
        Pattern::Fast { factor, child, .. } => with_param(factor, span, arg, &|f, s| {
            fast(frac(f), s, &|s2| q(child, s2, arg))
        }),
        Pattern::Slow { factor, child, .. } => with_param(factor, span, arg, &|f, s| {
            let f = frac(f);
            if f.is_zero() {
                return Vec::new();
            }
            fast(Fraction::ONE / f, s, &|s2| q(child, s2, arg))
        }),
        Pattern::Early { amount, child, .. } => with_param(amount, span, arg, &|a, s| {
            shift(-frac(a), s, &|s2| q(child, s2, arg))
        }),
        Pattern::Late { amount, child, .. } => with_param(amount, span, arg, &|a, s| {
            shift(frac(a), s, &|s2| q(child, s2, arg))
        }),
        Pattern::Rev { child, .. } => rev(span, &|s| q(child, s, arg)),
        Pattern::Ply { n, child, .. } => with_param(n, span, arg, &|n, s| {
            ply(frac(n), s, &|s2| q(child, s2, arg))
        }),
        Pattern::Euclid {
            pulses,
            steps,
            rotation,
            child,
            ..
        } => with_param(pulses, span, arg, &|pu, s| {
            with_param(steps, s, arg, &|st, s2| {
                with_param(rotation, s2, arg, &|ro, s3| {
                    euclid(
                        pu.floor() as i64,
                        st.floor() as i64,
                        ro.floor() as i64,
                        s3,
                        &|s4| q(child, s4, arg),
                    )
                })
            })
        }),
        Pattern::DegradeBy {
            amount,
            seed,
            child,
            ..
        } => with_param(amount, span, arg, &|a, s| {
            q(child, s, arg)
                .into_iter()
                .filter(|h| rand_at(seed.unwrap_or(0), h.onset()) >= a)
                .collect()
        }),
        Pattern::Every {
            n,
            transform,
            child,
            ..
        } => with_param(n, span, arg, &|n, s| {
            let n = n.floor() as i64;
            let child_q = |s2: TimeSpan| q(child, s2, arg);
            if n <= 0 {
                return child_q(s);
            }
            s.cycles()
                .into_iter()
                .flat_map(|piece| {
                    if piece.begin.floor().rem_euclid(n) == 0 {
                        apply_fn(transform, piece, arg, &child_q)
                    } else {
                        child_q(piece)
                    }
                })
                .collect()
        }),
        Pattern::Off {
            amount,
            transform,
            child,
            ..
        } => {
            let child_q = |s: TimeSpan| q(child, s, arg);
            let shifted =
                |s: TimeSpan| with_param(amount, s, arg, &|a, s2| shift(frac(a), s2, &child_q));
            let mut out = child_q(span);
            out.extend(apply_fn(transform, span, arg, &shifted));
            out
        }
        Pattern::Struct { mask, child, .. } => {
            let m: Vec<Hap> = q(mask, span, arg)
                .into_iter()
                .filter(|h| h.value.values().all(Scalar::is_truthy))
                .collect();
            app_right(m, &|s| q(child, s, arg))
        }
        Pattern::Control {
            name, value, child, ..
        } => control(name, value, child.as_deref(), span, arg),
        Pattern::Output { target, child, .. } => {
            let (kind, id) = match target {
                OutputTarget::Pads { bank } => ("pads", Scalar::Num(f64::from(*bank))),
                OutputTarget::Inst { id } => ("inst", Scalar::Str(id.clone())),
                OutputTarget::Track { name } => ("track", Scalar::Str(name.clone())),
            };
            q(child, span, arg)
                .into_iter()
                .map(|mut h| {
                    h.value
                        .insert("out".to_owned(), Scalar::Str(kind.to_owned()));
                    h.value.insert("outId".to_owned(), id.clone());
                    h
                })
                .collect()
        }
        // A transform on its own has no input: nothing to play.
        Pattern::Fn { .. } => Vec::new(),
        Pattern::Arg { .. } => arg.map(|f| f(span)).unwrap_or_default(),
    }
}

/// Applies a transform node to `input`.
fn apply_fn(
    transform: &Pattern,
    span: TimeSpan,
    outer: Option<ArgFn<'_>>,
    input: ArgFn<'_>,
) -> Vec<Hap> {
    match transform {
        Pattern::Fn { body, .. } => q(body, span, Some(input)),
        // A plain pattern used as a transform replaces its input.
        other => q(other, span, outer),
    }
}

/// Patterned parameter (Tidal `tParam`, inner join): constant numbers apply to
/// the whole span; a pattern is queried and each of its events applies its
/// value inside its own part.
fn with_param(
    param: &Param,
    span: TimeSpan,
    arg: Option<ArgFn<'_>>,
    f: &dyn Fn(f64, TimeSpan) -> Vec<Hap>,
) -> Vec<Hap> {
    match param {
        Param::Number(x) => f(*x, span),
        Param::Pattern(p) => q(p, span, arg)
            .into_iter()
            .flat_map(|outer| {
                let Some(x) = numeric(&outer.value) else {
                    return Vec::new();
                };
                let mut inner = f(x, outer.part);
                for h in &mut inner {
                    h.locations.extend(outer.locations.iter().copied());
                    h.node_ids.extend(outer.node_ids.iter().cloned());
                }
                inner
            })
            .collect(),
    }
}

/// One event per cycle.
fn pure(value: &ValueMap, locations: Vec<Span>, span: TimeSpan) -> Vec<Hap> {
    span.cycles()
        .into_iter()
        .map(|part| {
            let b = part.begin.sam();
            Hap {
                whole: Some(TimeSpan::new(b, b + Fraction::ONE)),
                part,
                value: value.clone(),
                locations: locations.clone(),
                node_ids: Vec::new(),
            }
        })
        .collect()
}

fn fast(f: Fraction, span: TimeSpan, child: ArgFn<'_>) -> Vec<Hap> {
    if f.is_zero() {
        return Vec::new();
    }
    if f < Fraction::ZERO {
        let g = -f;
        return rev(span, &|s| fast(g, s, child));
    }
    child(span.map(&|t| t * f))
        .into_iter()
        .map(|h| h.map_time(&|t| t / f))
        .collect()
}

fn shift(by: Fraction, span: TimeSpan, child: ArgFn<'_>) -> Vec<Hap> {
    child(span.map(&|t| t - by))
        .into_iter()
        .map(|h| h.map_time(&|t| t + by))
        .collect()
}

fn rev(span: TimeSpan, child: ArgFn<'_>) -> Vec<Hap> {
    span.cycles()
        .into_iter()
        .flat_map(|piece| {
            let c = piece.begin.sam();
            let axis = c + c + Fraction::ONE;
            let reflect = move |s: TimeSpan| TimeSpan::new(axis - s.end, axis - s.begin);
            child(reflect(piece)).into_iter().map(move |mut h| {
                h.whole = h.whole.map(reflect);
                h.part = reflect(h.part);
                h
            })
        })
        .collect()
}

/// Squeezes the child's cycle `c` into `[c + s, c + t)` of each cycle (Tidal `compressArc`).
fn compress(s: Fraction, t: Fraction, span: TimeSpan, child: ArgFn<'_>) -> Vec<Hap> {
    let width = t - s;
    if width <= Fraction::ZERO {
        return Vec::new();
    }
    span.cycles()
        .into_iter()
        .flat_map(|piece| {
            let c = piece.begin.sam();
            let slot = TimeSpan::new(c + s, c + t);
            let Some(inter) = piece.intersect(&slot) else {
                return Vec::new();
            };
            let to_child = |x: Fraction| c + (x - c - s) / width;
            let from_child = |y: Fraction| c + s + (y - c) * width;
            child(inter.map(&to_child))
                .into_iter()
                .map(|h| h.map_time(&from_child))
                .collect()
        })
        .collect()
}

fn timecat(
    children: &[Pattern],
    weights: Option<&[f64]>,
    span: TimeSpan,
    arg: Option<ArgFn<'_>>,
) -> Vec<Hap> {
    let ws: Vec<Fraction> = (0..children.len())
        .map(|i| {
            weights
                .and_then(|w| w.get(i))
                .map_or(Fraction::ONE, |x| frac(*x))
        })
        .collect();
    let total = ws
        .iter()
        .filter(|w| **w > Fraction::ZERO)
        .fold(Fraction::ZERO, |a, b| a + *b);
    if total.is_zero() {
        return Vec::new();
    }
    let mut acc = Fraction::ZERO;
    let mut out = Vec::new();
    for (child, w) in children.iter().zip(ws) {
        if w <= Fraction::ZERO {
            continue;
        }
        let s = acc / total;
        acc += w;
        let t = acc / total;
        out.extend(compress(s, t, span, &|s2| q(child, s2, arg)));
    }
    out
}

fn slowcat(children: &[Pattern], span: TimeSpan, arg: Option<ArgFn<'_>>) -> Vec<Hap> {
    let n = children.len() as i64;
    if n == 0 {
        return Vec::new();
    }
    span.cycles()
        .into_iter()
        .flat_map(|piece| {
            let cyc = piece.begin.floor();
            let i = cyc.rem_euclid(n);
            // The child sees its own cycle count: cycle `cyc` plays the child's cycle `cyc div n`.
            let offset = Fraction::from_int(cyc - (cyc - i).div_euclid(n));
            let child = &children[i as usize];
            shift(offset, piece, &|s| q(child, s, arg))
        })
        .collect()
}

fn ply(n: Fraction, span: TimeSpan, child: ArgFn<'_>) -> Vec<Hap> {
    if n <= Fraction::ZERO {
        return Vec::new();
    }
    let count = n.ceil();
    let mut out = Vec::new();
    for h in child(span) {
        let Some(w) = h.whole else { continue };
        let d = w.duration() / n;
        for k in 0..count {
            let sub = TimeSpan::new(
                w.begin + d * Fraction::from_int(k),
                w.begin + d * Fraction::from_int(k + 1),
            );
            if let Some(part) = sub.intersect(&h.part) {
                out.push(Hap {
                    whole: Some(sub),
                    part,
                    value: h.value.clone(),
                    locations: h.locations.clone(),
                    node_ids: h.node_ids.clone(),
                });
            }
        }
    }
    out
}

/// Euclidean structure; values sampled from the child (Strudel's `struct` semantics).
fn euclid(pulses: i64, steps: i64, rotation: i64, span: TimeSpan, child: ArgFn<'_>) -> Vec<Hap> {
    if steps <= 0 {
        return Vec::new();
    }
    let mut bools = bjorklund(pulses.unsigned_abs() as usize, steps as usize);
    if pulses < 0 {
        bools.iter_mut().for_each(|b| *b = !*b);
    }
    bools.rotate_left(rotation.rem_euclid(steps) as usize);
    let step = Fraction::new(1, steps);
    let mut mask = Vec::new();
    for piece in span.cycles() {
        let c = piece.begin.sam();
        for (i, on) in bools.iter().enumerate() {
            if !on {
                continue;
            }
            let slot = TimeSpan::new(
                c + step * Fraction::from_int(i as i64),
                c + step * Fraction::from_int(i as i64 + 1),
            );
            if let Some(part) = piece.intersect(&slot) {
                mask.push(Hap {
                    whole: Some(slot),
                    part,
                    value: ValueMap::new(),
                    locations: Vec::new(),
                    node_ids: Vec::new(),
                });
            }
        }
    }
    app_right(mask, child)
}

/// Structure from `structure`, values from `values` (Tidal `<~`-free `appRight` / Strudel `.out`).
fn app_right(structure: Vec<Hap>, values: ArgFn<'_>) -> Vec<Hap> {
    let mut out = Vec::new();
    for m in structure {
        for v in values(m.whole_or_part()) {
            if let Some(part) = v.part.intersect(&m.part) {
                let mut locations = v.locations;
                locations.extend(m.locations.iter().copied());
                let mut node_ids = v.node_ids;
                node_ids.extend(m.node_ids.iter().cloned());
                out.push(Hap {
                    whole: m.whole,
                    part,
                    value: v.value,
                    locations,
                    node_ids,
                });
            }
        }
    }
    out
}

/// Maps a raw value hap into control keys.
fn control_values(name: &str, raw_value: &ValueMap) -> ValueMap {
    let mut out: ValueMap = raw_value
        .iter()
        .filter(|(k, _)| k.as_str() != "value")
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let Some(v) = raw_value.get("value") else {
        return out;
    };
    match name {
        "s" | "sound" => match v {
            Scalar::Str(s) => match s.split_once(':') {
                Some((sound, idx)) => {
                    out.insert("s".to_owned(), Scalar::Str(sound.to_owned()));
                    if let Ok(n) = idx.parse::<f64>() {
                        out.insert("n".to_owned(), Scalar::Num(n));
                    }
                }
                None => {
                    out.insert("s".to_owned(), v.clone());
                }
            },
            Scalar::Num(x) => {
                out.insert("s".to_owned(), Scalar::Str(x.to_string()));
            }
        },
        "note" => {
            let midi = match v {
                Scalar::Num(x) => Some(*x),
                Scalar::Str(s) => s.parse().ok().or_else(|| note_to_midi(s)),
            };
            out.insert(
                "note".to_owned(),
                midi.map_or_else(|| v.clone(), Scalar::Num),
            );
        }
        _ => {
            out.insert(name.to_owned(), v.clone());
        }
    }
    out
}

fn control(
    name: &str,
    value: &Param,
    child: Option<&Pattern>,
    span: TimeSpan,
    arg: Option<ArgFn<'_>>,
) -> Vec<Hap> {
    let values = |s: TimeSpan| -> Vec<Hap> {
        match value {
            Param::Number(x) => pure(&raw(&Scalar::Num(*x)), Vec::new(), s),
            Param::Pattern(p) => q(p, s, arg),
        }
    };
    match child {
        None => values(span)
            .into_iter()
            .map(|mut h| {
                h.value = control_values(name, &h.value);
                h
            })
            .collect(),
        Some(child) => {
            // appLeft: structure from the child, values sampled over each child event.
            let mut out = Vec::new();
            for l in q(child, span, arg) {
                for r in values(l.whole_or_part()) {
                    if let Some(part) = l.part.intersect(&r.part) {
                        let mut value = l.value.clone();
                        value.extend(control_values(name, &r.value));
                        let mut locations = l.locations.clone();
                        locations.extend(r.locations.iter().copied());
                        let mut node_ids = l.node_ids.clone();
                        node_ids.extend(r.node_ids.iter().cloned());
                        out.push(Hap {
                            whole: l.whole,
                            part,
                            value,
                            locations,
                            node_ids,
                        });
                    }
                }
            }
            out
        }
    }
}

#[cfg(test)]
mod node_id_tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use crate::ast::from_json;

    #[test]
    fn haps_carry_the_ids_of_the_nodes_that_produced_them() {
        let p = from_json(
            r#"{"schema":1,"root":{"type":"control","name":"gain","id":"g",
                "value":{"type":"atom","id":"v","value":0.5},
                "child":{"type":"fast","id":"f","factor":2,
                         "child":{"type":"atom","id":"a","value":"bd"}}}}"#,
        )
        .unwrap();
        let haps = onsets(&p, Fraction::ZERO, Fraction::ONE);
        assert_eq!(haps.len(), 2);
        for h in &haps {
            assert_eq!(h.node_ids, ["a", "f", "v", "g"]);
        }
    }

    #[test]
    fn nodes_without_ids_add_nothing() {
        let p = crate::mini::parse_mini("bd sd").unwrap();
        assert!(
            onsets(&p, Fraction::ZERO, Fraction::ONE)
                .iter()
                .all(|h| h.node_ids.is_empty())
        );
    }
}
