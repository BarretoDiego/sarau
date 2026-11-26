//! Mini-notation (the language inside `s("...")`): parser and printer.
//!
//! | Syntax | Meaning | AST |
//! |---|---|---|
//! | `bd sd hh` | steps dividing the cycle | `seq` |
//! | `~` | rest | `silence` |
//! | `[a b]` | subdivision | `seq` |
//! | `<a b>` | one per cycle | `slowcat` |
//! | `a, b` (top level or inside `[]`/`<>`) | layers | `stack` |
//! | `a*n`, `a/n` (`n` may be `<2 3>`, `[2 3]`) | faster / slower | `fast` / `slow` |
//! | `a!n`, `a!`, `a !` | repeat as extra steps | copies in `seq` |
//! | `a@n`, `a _ _` | step weight | `seq.weights` |
//! | `a?`, `a?0.3` | drop with probability 0.5 / 0.3 | `degradeBy` (seed = index of the `?`) |
//! | `a(3,8)`, `a(3,8,2)` (args may be sequences) | euclid | `euclid` |
//! | `bd:3` | sound + variation | atom `"bd:3"` |
//! | `a . b c` | groups split by dots | `seq` of `seq`s |
//! | `0 -2 1.5`, `c3 e3 c#4 eb2` | numbers, note names | atoms |

use std::fmt;

use crate::ast::{Param, Pattern};
use crate::value::{Scalar, Span};

/// A mini-notation syntax error, with its location for editor squiggles.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParseError {
    /// Human-readable description.
    pub message: String,
    /// Byte range of the offending text.
    pub span: Span,
    /// 1-based line of `span.start`.
    pub line: usize,
    /// 1-based column (in characters) of `span.start`.
    pub col: usize,
}

impl fmt::Display for ParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}:{}: {}", self.line, self.col, self.message)
    }
}

impl std::error::Error for ParseError {}

/// Parses mini-notation into a pattern. Atoms carry their byte [`Span`].
pub fn parse_mini(src: &str) -> Result<Pattern, ParseError> {
    let mut p = Parser {
        src,
        bytes: src.as_bytes(),
        pos: 0,
        next_seed: 0,
    };
    let pat = p.layers(None)?;
    p.skip_ws();
    if p.pos < p.bytes.len() {
        return Err(p.error_at("unexpected character", p.pos, p.char_end(p.pos)));
    }
    Ok(pat)
}

struct Step {
    node: Pattern,
    weight: f64,
}

struct Parser<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
    next_seed: u64,
}

fn is_word_char(c: u8) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, b'#' | b'.' | b':' | b'_' | b'-' | b'\'')
}

fn is_boundary(c: Option<u8>) -> bool {
    c.is_none_or(|c| c.is_ascii_whitespace() || matches!(c, b']' | b'>' | b',' | b')'))
}

impl Parser<'_> {
    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn peek_at(&self, offset: usize) -> Option<u8> {
        self.bytes.get(self.pos + offset).copied()
    }

    fn skip_ws(&mut self) {
        while self.peek().is_some_and(|c| c.is_ascii_whitespace()) {
            self.pos += 1;
        }
    }

    fn char_end(&self, at: usize) -> usize {
        let mut e = at + 1;
        while e < self.bytes.len() && !self.src.is_char_boundary(e) {
            e += 1;
        }
        e.min(self.bytes.len())
    }

    fn error_at(&self, message: &str, start: usize, end: usize) -> ParseError {
        let before = &self.src[..start.min(self.src.len())];
        let line = before.matches('\n').count() + 1;
        let col = before.rsplit('\n').next().map_or(0, |l| l.chars().count()) + 1;
        ParseError {
            message: message.to_owned(),
            span: Span::new(start, end),
            line,
            col,
        }
    }

    fn unexpected(&self) -> ParseError {
        if self.pos >= self.bytes.len() {
            return self.error_at("unexpected end of input", self.pos, self.pos);
        }
        let end = self.char_end(self.pos);
        let msg = format!("unexpected '{}'", &self.src[self.pos..end]);
        self.error_at(&msg, self.pos, end)
    }

    /// `seq (',' seq)*`, closed by `close` (or end of input when `None`).
    fn layers(&mut self, close: Option<(u8, usize)>) -> Result<Pattern, ParseError> {
        self.layers_inner(close, false)
    }

    fn layers_inner(
        &mut self,
        close: Option<(u8, usize)>,
        alt: bool,
    ) -> Result<Pattern, ParseError> {
        let mut layers = vec![self.sequence(close, alt)?];
        loop {
            self.skip_ws();
            if self.peek() == Some(b',') {
                self.pos += 1;
                layers.push(self.sequence(close, alt)?);
            } else {
                break;
            }
        }
        Ok(if layers.len() == 1 {
            layers.pop().unwrap_or_else(Pattern::silence)
        } else {
            Pattern::stack(layers)
        })
    }

    fn sequence(&mut self, close: Option<(u8, usize)>, alt: bool) -> Result<Pattern, ParseError> {
        let mut groups: Vec<Vec<Step>> = Vec::new();
        let mut current: Vec<Step> = Vec::new();
        loop {
            self.skip_ws();
            let c = self.peek();
            match c {
                None => {
                    if let Some((ch, open)) = close {
                        let opener = match ch {
                            b']' => "unclosed '['",
                            b'>' => "unclosed '<'",
                            _ => "unclosed '('",
                        };
                        return Err(self.error_at(opener, open, open + 1));
                    }
                    break;
                }
                Some(b',') => break,
                Some(ch) if close.is_some_and(|(cl, _)| cl == ch) => break,
                Some(b']' | b'>' | b')') => return Err(self.unexpected()),
                Some(b'.') if is_boundary(self.peek_at(1)) => {
                    self.pos += 1;
                    groups.push(std::mem::take(&mut current));
                }
                Some(b'_') if is_boundary(self.peek_at(1)) => {
                    let at = self.pos;
                    self.pos += 1;
                    match current.last_mut() {
                        Some(last) => last.weight += 1.0,
                        None => {
                            return Err(self.error_at("'_' needs a step before it", at, at + 1));
                        }
                    }
                }
                Some(b'!') => {
                    let at = self.pos;
                    self.pos += 1;
                    match current.last() {
                        Some(last) => {
                            let copy = Step {
                                node: last.node.clone(),
                                weight: last.weight,
                            };
                            current.push(copy);
                        }
                        None => {
                            return Err(self.error_at("'!' needs a step before it", at, at + 1));
                        }
                    }
                }
                Some(_) => current.extend(self.step()?),
            }
        }
        let had_groups = !groups.is_empty();
        groups.push(current);
        if had_groups {
            let children: Vec<Pattern> = groups.into_iter().map(|g| build(g, false)).collect();
            Ok(if alt {
                Pattern::slowcat(children)
            } else {
                Pattern::seq(children)
            })
        } else {
            Ok(build(groups.pop().unwrap_or_default(), alt))
        }
    }

    /// A term followed by adjacent modifiers.
    fn step(&mut self) -> Result<Vec<Step>, ParseError> {
        let mut node = self.term()?;
        let mut weight = 1.0;
        let mut copies = 1usize;
        loop {
            match self.peek() {
                Some(b'*') => {
                    self.pos += 1;
                    let factor = self.factor()?;
                    node = Pattern::Fast {
                        id: None,
                        factor,
                        child: Box::new(node),
                    };
                }
                Some(b'/') => {
                    self.pos += 1;
                    let factor = self.factor()?;
                    node = Pattern::Slow {
                        id: None,
                        factor,
                        child: Box::new(node),
                    };
                }
                Some(b'!') => {
                    self.pos += 1;
                    if self.peek().is_some_and(|c| c.is_ascii_digit()) {
                        let at = self.pos;
                        let n = self.number()?;
                        if n < 1.0 || n.fract() != 0.0 {
                            return Err(self.error_at(
                                "'!' expects a whole number >= 1",
                                at,
                                self.pos,
                            ));
                        }
                        copies = n as usize;
                    } else {
                        copies += 1;
                    }
                }
                Some(b'@') => {
                    self.pos += 1;
                    let at = self.pos;
                    weight = self.number()?;
                    if weight < 0.0 {
                        return Err(self.error_at(
                            "'@' expects a non-negative weight",
                            at,
                            self.pos,
                        ));
                    }
                }
                Some(b'?') => {
                    self.pos += 1;
                    let amount = if self.peek().is_some_and(|c| c.is_ascii_digit() || c == b'.') {
                        self.number()?
                    } else {
                        0.5
                    };
                    let seed = self.next_seed;
                    self.next_seed += 1;
                    node = Pattern::DegradeBy {
                        id: None,
                        amount: Param::Number(amount),
                        seed: Some(seed),
                        child: Box::new(node),
                    };
                }
                Some(b'(') => {
                    let open = self.pos;
                    self.pos += 1;
                    let mut args = Vec::new();
                    loop {
                        args.push(self.sequence(Some((b')', open)), false)?);
                        self.skip_ws();
                        match self.peek() {
                            Some(b',') => self.pos += 1,
                            Some(b')') => {
                                self.pos += 1;
                                break;
                            }
                            _ => return Err(self.unexpected()),
                        }
                    }
                    if !(2..=3).contains(&args.len()) {
                        return Err(self.error_at(
                            "euclid expects (pulses, steps) or (pulses, steps, rotation)",
                            open,
                            self.pos,
                        ));
                    }
                    let mut it = args.into_iter().map(to_param);
                    let pulses = it.next().unwrap_or_default();
                    let steps = it.next().unwrap_or_default();
                    let rotation = it.next().unwrap_or_default();
                    node = Pattern::Euclid {
                        id: None,
                        pulses,
                        steps,
                        rotation,
                        child: Box::new(node),
                    };
                }
                _ => break,
            }
        }
        Ok((0..copies)
            .map(|_| Step {
                node: node.clone(),
                weight,
            })
            .collect())
    }

    fn factor(&mut self) -> Result<Param, ParseError> {
        Ok(to_param(self.term()?))
    }

    fn number(&mut self) -> Result<f64, ParseError> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        while self.peek().is_some_and(|c| c.is_ascii_digit() || c == b'.') {
            self.pos += 1;
        }
        let end = if self.pos > start {
            self.pos
        } else {
            self.char_end(start).min(self.bytes.len())
        };
        self.src[start..self.pos]
            .parse()
            .map_err(|_| self.error_at("expected a number", start, end))
    }

    fn term(&mut self) -> Result<Pattern, ParseError> {
        match self.peek() {
            Some(b'[') => {
                let open = self.pos;
                self.pos += 1;
                let inner = self.layers(Some((b']', open)))?;
                self.pos += 1; // ']' (guaranteed by `sequence`)
                Ok(inner)
            }
            Some(b'<') => {
                let open = self.pos;
                self.pos += 1;
                let inner = self.layers_inner(Some((b'>', open)), true)?;
                self.pos += 1; // '>'
                Ok(inner)
            }
            Some(b'~') => {
                self.pos += 1;
                Ok(Pattern::silence())
            }
            Some(c)
                if c.is_ascii_alphanumeric()
                    || c == b'#'
                    || (matches!(c, b'-' | b'.')
                        && self
                            .peek_at(1)
                            .is_some_and(|d| d.is_ascii_digit() || d == b'.')) =>
            {
                let start = self.pos;
                self.pos += 1;
                while self.peek().is_some_and(is_word_char) {
                    self.pos += 1;
                }
                let text = &self.src[start..self.pos];
                let numeric_start = c.is_ascii_digit() || matches!(c, b'-' | b'.');
                let value = match text.parse::<f64>() {
                    Ok(x) if numeric_start => Scalar::Num(x),
                    _ if numeric_start => {
                        return Err(self.error_at("invalid number", start, self.pos));
                    }
                    _ => Scalar::Str(text.to_owned()),
                };
                Ok(Pattern::Atom {
                    id: None,
                    value,
                    span: Some(Span::new(start, self.pos)),
                })
            }
            _ => Err(self.unexpected()),
        }
    }
}

fn to_param(p: Pattern) -> Param {
    match p {
        Pattern::Atom {
            value: Scalar::Num(x),
            id: None,
            ..
        } => Param::Number(x),
        other => Param::Pattern(Box::new(other)),
    }
}

fn build(steps: Vec<Step>, alt: bool) -> Pattern {
    let weighted = steps.iter().any(|s| s.weight != 1.0);
    let (nodes, weights): (Vec<Pattern>, Vec<f64>) =
        steps.into_iter().map(|s| (s.node, s.weight)).unzip();
    let weights = weighted.then_some(weights);
    if alt {
        return Pattern::Slowcat {
            id: None,
            children: nodes,
            weights,
        };
    }
    match nodes.len() {
        0 => Pattern::silence(),
        1 => nodes.into_iter().next().unwrap_or_else(Pattern::silence),
        _ => Pattern::Seq {
            id: None,
            children: nodes,
            weights,
        },
    }
}

// ---------------------------------------------------------------- printer

fn fmt_num(x: f64) -> String {
    format!("{x}")
}

/// `true` when `s` prints as a single mini-notation word that parses back to the same string.
fn is_word(s: &str) -> bool {
    let b = s.as_bytes();
    let Some(&first) = b.first() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == b'#') && b.iter().all(|c| is_word_char(*c))
}

fn param_is_mini(p: &Param) -> bool {
    match p {
        Param::Number(x) => x.is_finite(),
        Param::Pattern(p) => is_mini(p),
    }
}

/// `true` when the tree can be written as mini-notation (ids are not representable and are ignored).
pub fn is_mini(p: &Pattern) -> bool {
    match p {
        Pattern::Silence { .. } => true,
        Pattern::Atom { value, .. } => match value {
            Scalar::Num(x) => x.is_finite(),
            Scalar::Str(s) => is_word(s),
        },
        Pattern::Seq {
            children, weights, ..
        }
        | Pattern::Slowcat {
            children, weights, ..
        } => {
            children.iter().all(is_mini)
                && weights.as_ref().is_none_or(|w| {
                    w.len() == children.len() && w.iter().all(|x| x.is_finite() && *x >= 0.0)
                })
        }
        Pattern::Stack { children, .. } => !children.is_empty() && children.iter().all(is_mini),
        Pattern::Fast { factor, child, .. } | Pattern::Slow { factor, child, .. } => {
            param_is_mini(factor) && is_mini(child)
        }
        Pattern::Euclid {
            pulses,
            steps,
            rotation,
            child,
            ..
        } => {
            param_is_mini(pulses)
                && param_is_mini(steps)
                && param_is_mini(rotation)
                && is_mini(child)
        }
        Pattern::DegradeBy {
            amount: Param::Number(a),
            child,
            ..
        } => a.is_finite() && *a >= 0.0 && is_mini(child),
        _ => false,
    }
}

/// Prints a pattern as mini-notation, or `None` if it is not expressible
/// ([`is_mini`]). Steps repeated with `!` come back as explicit copies, and `?`
/// seeds are re-assigned by position when parsed again.
pub fn print_mini(p: &Pattern) -> Option<String> {
    if !is_mini(p) {
        return None;
    }
    Some(match p {
        Pattern::Stack { children, .. } => children
            .iter()
            .map(seq_level)
            .collect::<Vec<_>>()
            .join(", "),
        other => seq_level(other),
    })
}

fn weighted_steps(children: &[Pattern], weights: Option<&Vec<f64>>) -> String {
    children
        .iter()
        .enumerate()
        .map(|(i, c)| {
            let w = weights.and_then(|w| w.get(i)).copied().unwrap_or(1.0);
            if w == 1.0 {
                step(c)
            } else {
                format!("{}@{}", step(c), fmt_num(w))
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn seq_level(p: &Pattern) -> String {
    match p {
        Pattern::Seq {
            children, weights, ..
        } if children.len() > 1 => weighted_steps(children, weights.as_ref()),
        other => step(other),
    }
}

fn param_term(p: &Param) -> String {
    match p {
        Param::Number(x) => fmt_num(*x),
        Param::Pattern(p) => match **p {
            Pattern::Fast { .. }
            | Pattern::Slow { .. }
            | Pattern::Euclid { .. }
            | Pattern::DegradeBy { .. } => {
                format!("[{}]", step(p))
            }
            _ => step(p),
        },
    }
}

fn param_seq(p: &Param) -> String {
    match p {
        Param::Number(x) => fmt_num(*x),
        Param::Pattern(p) if matches!(**p, Pattern::Stack { .. }) => step(p),
        Param::Pattern(p) => seq_level(p),
    }
}

fn step(p: &Pattern) -> String {
    match p {
        Pattern::Silence { .. } => "~".to_owned(),
        Pattern::Atom { value, .. } => match value {
            Scalar::Num(x) => fmt_num(*x),
            Scalar::Str(s) => s.clone(),
        },
        Pattern::Seq {
            children, weights, ..
        } => {
            if children.is_empty() {
                "~".to_owned()
            } else {
                format!("[{}]", weighted_steps(children, weights.as_ref()))
            }
        }
        Pattern::Stack { children, .. } => {
            format!(
                "[{}]",
                children
                    .iter()
                    .map(seq_level)
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        }
        Pattern::Slowcat {
            children, weights, ..
        } => {
            format!("<{}>", weighted_steps(children, weights.as_ref()))
        }
        Pattern::Fast { factor, child, .. } => format!("{}*{}", step(child), param_term(factor)),
        Pattern::Slow { factor, child, .. } => format!("{}/{}", step(child), param_term(factor)),
        Pattern::Euclid {
            pulses,
            steps,
            rotation,
            child,
            ..
        } => {
            let rot = match rotation {
                Param::Number(x) if *x == 0.0 => String::new(),
                r => format!(",{}", param_seq(r)),
            };
            format!(
                "{}({},{}{rot})",
                step(child),
                param_seq(pulses),
                param_seq(steps)
            )
        }
        Pattern::DegradeBy { amount, child, .. } => match amount {
            Param::Number(a) if *a == 0.5 => format!("{}?", step(child)),
            Param::Number(a) => format!("{}?{}", step(child), fmt_num(*a)),
            Param::Pattern(_) => step(child),
        },
        _ => "~".to_owned(),
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::float_cmp)]
    use super::*;

    fn a(s: &str) -> Pattern {
        Pattern::atom(s)
    }

    fn parse(s: &str) -> Pattern {
        parse_mini(s).unwrap().without_spans()
    }

    #[test]
    fn sequences_rests_and_brackets() {
        assert_eq!(parse("bd sd"), Pattern::seq(vec![a("bd"), a("sd")]));
        assert_eq!(parse("bd"), a("bd"));
        assert_eq!(parse(""), Pattern::silence());
        assert_eq!(parse("[]"), Pattern::silence());
        assert_eq!(
            parse("bd [~ sd]"),
            Pattern::seq(vec![
                a("bd"),
                Pattern::seq(vec![Pattern::silence(), a("sd")])
            ])
        );
        assert_eq!(parse("<a b>"), Pattern::slowcat(vec![a("a"), a("b")]));
        assert_eq!(
            parse("[bd, hh*2]"),
            Pattern::stack(vec![a("bd"), a("hh").fast(2.0)])
        );
        assert_eq!(parse("bd, hh"), Pattern::stack(vec![a("bd"), a("hh")]));
    }

    #[test]
    fn modifiers() {
        assert_eq!(
            parse("bd*<2 3>"),
            a("bd").fast(Pattern::slowcat(vec![
                Pattern::atom(2.0),
                Pattern::atom(3.0)
            ]))
        );
        assert_eq!(parse("bd/2"), a("bd").slow(2.0));
        assert_eq!(
            parse("bd!3 sd"),
            Pattern::seq(vec![a("bd"), a("bd"), a("bd"), a("sd")])
        );
        assert_eq!(
            parse("bd ! sd"),
            Pattern::seq(vec![a("bd"), a("bd"), a("sd")])
        );
        assert_eq!(
            parse("bd! sd"),
            Pattern::seq(vec![a("bd"), a("bd"), a("sd")])
        );
        assert_eq!(
            parse("bd@3 sd"),
            Pattern::Seq {
                id: None,
                children: vec![a("bd"), a("sd")],
                weights: Some(vec![3.0, 1.0])
            }
        );
        assert_eq!(parse("bd _ _ sd"), parse("bd@3 sd"));
        assert_eq!(
            parse("bd? sd?0.3"),
            Pattern::seq(vec![
                a("bd").degrade_by(0.5, Some(0)),
                a("sd").degrade_by(0.3, Some(1))
            ])
        );
        assert_eq!(parse("bd(3,8)"), a("bd").euclid(3.0, 8.0, 0.0));
        assert_eq!(parse("bd(3,8,2)"), a("bd").euclid(3.0, 8.0, 2.0));
        assert_eq!(
            parse("bd(<3 5>,8)"),
            a("bd").euclid(
                Pattern::slowcat(vec![Pattern::atom(3.0), Pattern::atom(5.0)]),
                8.0,
                0.0
            )
        );
        assert_eq!(parse("bd*2?"), a("bd").fast(2.0).degrade_by(0.5, Some(0)));
    }

    #[test]
    fn words_numbers_and_dots() {
        assert_eq!(parse("bd:3"), a("bd:3"));
        assert_eq!(
            parse("0 -2 1.5"),
            Pattern::seq(vec![
                Pattern::atom(0.0),
                Pattern::atom(-2.0),
                Pattern::atom(1.5)
            ])
        );
        assert_eq!(parse("c#4 eb2"), Pattern::seq(vec![a("c#4"), a("eb2")]));
        assert_eq!(
            parse("bd . hh hh"),
            Pattern::seq(vec![a("bd"), Pattern::seq(vec![a("hh"), a("hh")])])
        );
    }

    #[test]
    fn atoms_keep_spans() {
        let p = parse_mini("bd  sd:2").unwrap();
        let Pattern::Seq { children, .. } = p else {
            panic!()
        };
        assert!(matches!(
            children[0],
            Pattern::Atom {
                span: Some(Span { start: 0, end: 2 }),
                ..
            }
        ));
        assert!(matches!(
            children[1],
            Pattern::Atom {
                span: Some(Span { start: 4, end: 8 }),
                ..
            }
        ));
    }

    #[test]
    fn errors_have_spans_and_line_col() {
        let e = parse_mini("bd [sd").unwrap_err();
        assert_eq!(e.span, Span::new(3, 4));
        assert_eq!(e.message, "unclosed '['");
        let e = parse_mini("bd sd]").unwrap_err();
        assert_eq!((e.span, e.line, e.col), (Span::new(5, 6), 1, 6));
        let e = parse_mini("bd\n  sd >").unwrap_err();
        assert_eq!((e.line, e.col), (2, 6));
        let e = parse_mini("bd@x").unwrap_err();
        assert_eq!(e.message, "expected a number");
        assert_eq!(e.span.start, 3);
        let e = parse_mini("bd(3)").unwrap_err();
        assert!(e.message.starts_with("euclid"));
        assert!(parse_mini("bd <a b").is_err());
        assert!(parse_mini("! bd").is_err());
        assert!(parse_mini("bd $").is_err());
        assert!(parse_mini("1x2").is_err());
    }

    #[test]
    fn prints_mini() {
        for src in [
            "bd*2 [~ sd] hh*4",
            "<a b>",
            "bd(3,8,2)",
            "bd@3 sd",
            "[bd, hh*2]",
            "bd? sd?0.3",
            "bd*<2 3>",
            "bd(<3 5>,8)",
            "a, b c",
        ] {
            let p = parse(src);
            let printed = print_mini(&p).unwrap();
            assert_eq!(parse(&printed), p, "{src} -> {printed}");
        }
        assert_eq!(print_mini(&parse("bd*2 [~ sd]")).unwrap(), "bd*2 [~ sd]");
        assert_eq!(print_mini(&a("x").rev()), None);
    }
}
