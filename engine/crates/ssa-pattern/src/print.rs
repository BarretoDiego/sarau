//! AST → Strudel-style code, e.g. `s("bd*2 [~ sd]").fast(2).gain("<0.8 1>")`.
//!
//! Subtrees expressible as mini-notation are emitted as a quoted mini string;
//! everything else becomes function calls and a method chain. Transforms are
//! printed as arrow functions (`x => x.rev()`). Node ids and `?` seeds set by
//! hand are not representable in code.

use crate::ast::{OutputTarget, Param, Pattern};
use crate::mini::{is_mini, print_mini};

/// Prints `p` as Strudel-style code.
pub fn print_code(p: &Pattern) -> String {
    code(p, 0)
}

fn var(depth: usize) -> String {
    const NAMES: [&str; 4] = ["x", "y", "z", "w"];
    match NAMES.get(depth.saturating_sub(1)) {
        Some(n) => (*n).to_owned(),
        None => format!("x{depth}"),
    }
}

fn quote(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| format!("\"{s}\""))
}

fn num(x: f64) -> String {
    format!("{x}")
}

fn arg(p: &Param, depth: usize) -> String {
    match p {
        Param::Number(x) => num(*x),
        Param::Pattern(p) => code(p, depth),
    }
}

fn transform(t: &Pattern, depth: usize) -> String {
    match t {
        Pattern::Fn { body, .. } => format!("{} => {}", var(depth + 1), code(body, depth + 1)),
        other => format!("_ => {}", code(other, depth)),
    }
}

fn list(children: &[Pattern], depth: usize) -> String {
    children
        .iter()
        .map(|c| code(c, depth))
        .collect::<Vec<_>>()
        .join(", ")
}

fn weighted(children: &[Pattern], weights: &[f64], depth: usize) -> String {
    children
        .iter()
        .enumerate()
        .map(|(i, c)| {
            format!(
                "[{}, {}]",
                num(weights.get(i).copied().unwrap_or(1.0)),
                code(c, depth)
            )
        })
        .collect::<Vec<_>>()
        .join(", ")
}

fn code(p: &Pattern, depth: usize) -> String {
    if !matches!(p, Pattern::Arg { .. }) && is_mini(p) {
        if let Some(m) = print_mini(p) {
            return quote(&m);
        }
    }
    match p {
        Pattern::Silence { .. } => "silence".to_owned(),
        Pattern::Atom { value, .. } => {
            format!("pure({})", serde_json::to_string(value).unwrap_or_default())
        }
        Pattern::Seq {
            children, weights, ..
        } => match weights {
            Some(w) => format!("timeCat({})", weighted(children, w, depth)),
            None => format!("seq({})", list(children, depth)),
        },
        Pattern::Stack { children, .. } => format!("stack({})", list(children, depth)),
        Pattern::Slowcat {
            children, weights, ..
        } => match weights {
            Some(w) => {
                let total: f64 = w.iter().filter(|x| **x > 0.0).sum();
                format!(
                    "timeCat({}).slow({})",
                    weighted(children, w, depth),
                    num(total)
                )
            }
            None => format!("cat({})", list(children, depth)),
        },
        Pattern::Fast { factor, child, .. } => {
            format!("{}.fast({})", code(child, depth), arg(factor, depth))
        }
        Pattern::Slow { factor, child, .. } => {
            format!("{}.slow({})", code(child, depth), arg(factor, depth))
        }
        Pattern::Early { amount, child, .. } => {
            format!("{}.early({})", code(child, depth), arg(amount, depth))
        }
        Pattern::Late { amount, child, .. } => {
            format!("{}.late({})", code(child, depth), arg(amount, depth))
        }
        Pattern::Rev { child, .. } => format!("{}.rev()", code(child, depth)),
        Pattern::Ply { n, child, .. } => format!("{}.ply({})", code(child, depth), arg(n, depth)),
        Pattern::Euclid {
            pulses,
            steps,
            rotation,
            child,
            ..
        } => match rotation {
            Param::Number(r) if *r == 0.0 => format!(
                "{}.euclid({}, {})",
                code(child, depth),
                arg(pulses, depth),
                arg(steps, depth)
            ),
            r => format!(
                "{}.euclidRot({}, {}, {})",
                code(child, depth),
                arg(pulses, depth),
                arg(steps, depth),
                arg(r, depth)
            ),
        },
        Pattern::DegradeBy { amount, child, .. } => {
            format!("{}.degradeBy({})", code(child, depth), arg(amount, depth))
        }
        Pattern::Every {
            n,
            transform: t,
            child,
            ..
        } => format!(
            "{}.every({}, {})",
            code(child, depth),
            arg(n, depth),
            transform(t, depth)
        ),
        Pattern::Off {
            amount,
            transform: t,
            child,
            ..
        } => format!(
            "{}.off({}, {})",
            code(child, depth),
            arg(amount, depth),
            transform(t, depth)
        ),
        Pattern::Struct { mask, child, .. } => {
            format!("{}.struct({})", code(child, depth), code(mask, depth))
        }
        Pattern::Control {
            name, value, child, ..
        } => match child {
            None => format!("{name}({})", arg(value, depth)),
            Some(c) => format!("{}.{name}({})", code(c, depth), arg(value, depth)),
        },
        Pattern::Output { target, child, .. } => match target {
            OutputTarget::Pads { bank } => format!("{}.pads({bank})", code(child, depth)),
            OutputTarget::Inst { id } => format!("{}.inst({})", code(child, depth), quote(id)),
            OutputTarget::Track { name } => {
                format!("{}.track({})", code(child, depth), quote(name))
            }
        },
        Pattern::Fn { .. } => transform(p, depth),
        Pattern::Arg { .. } => var(depth),
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use crate::ast::OutputTarget;
    use crate::mini::parse_mini;

    fn mini(s: &str) -> Pattern {
        parse_mini(s).unwrap()
    }

    #[test]
    fn prints_method_chain_with_mini_strings() {
        let p = Pattern::source("s", mini("bd*2 [~ sd]"))
            .fast(2.0)
            .control("gain", mini("<0.8 1>"));
        assert_eq!(
            print_code(&p),
            r#"s("bd*2 [~ sd]").fast(2).gain("<0.8 1>")"#
        );
    }

    #[test]
    fn prints_transforms_and_outputs() {
        let p = Pattern::source("note", mini("c3 e3 g3"))
            .every(4.0, Pattern::func(Pattern::arg().rev()))
            .off(0.125, Pattern::func(Pattern::arg().control("gain", 0.5)))
            .output(OutputTarget::Pads { bank: 0 });
        assert_eq!(
            print_code(&p),
            r#"note("c3 e3 g3").every(4, x => x.rev()).off(0.125, x => x.gain(0.5)).pads(0)"#
        );
        let nested = Pattern::source("s", mini("bd")).every(
            2.0,
            Pattern::func(Pattern::arg().every(3.0, Pattern::func(Pattern::arg().fast(2.0)))),
        );
        assert_eq!(
            print_code(&nested),
            r#"s("bd").every(2, x => x.every(3, y => y.fast(2)))"#
        );
    }

    #[test]
    fn mini_subtrees_inside_combinators() {
        let p = Pattern::stack(vec![
            Pattern::source("s", mini("bd(3,8)")),
            mini("a b").rev(),
        ]);
        assert_eq!(print_code(&p), r#"stack(s("bd(3,8)"), "a b".rev())"#);
        assert_eq!(
            print_code(&mini("a b").euclid(3.0, 8.0, 2.0).ply(2.0)),
            r#""[a b](3,8,2)".ply(2)"#
        );
    }
}
