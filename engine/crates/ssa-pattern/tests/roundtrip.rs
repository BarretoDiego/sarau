//! Property tests: mini-notation print → parse and JSON round trips over random ASTs.
#![allow(clippy::unwrap_used, clippy::expect_used, missing_docs)]

use proptest::prelude::*;
use ssa_pattern::{Param, Pattern, Scalar, from_json, parse_mini, print_code, print_mini, to_json};

fn leaf() -> impl Strategy<Value = Pattern> {
    prop_oneof![
        prop::sample::select(vec!["bd", "sd", "hh", "bd:3", "c#4", "eb2", "cp"])
            .prop_map(Pattern::atom),
        prop::sample::select(vec![0.0, 1.0, -2.0, 0.25, 3.0]).prop_map(Pattern::atom),
        Just(Pattern::silence()),
    ]
}

fn weights(n: usize) -> impl Strategy<Value = Option<Vec<f64>>> {
    prop::option::of(prop::collection::vec(
        prop::sample::select(vec![1.0, 2.0, 0.5, 3.0]),
        n,
    ))
    .prop_map(|w| w.filter(|w| w.iter().any(|x| *x != 1.0)))
}

fn factor() -> impl Strategy<Value = Param> {
    prop_oneof![
        prop::sample::select(vec![2.0, 3.0, 0.5, 1.5]).prop_map(Param::Number),
        prop::collection::vec(prop::sample::select(vec![1.0, 2.0, 3.0]), 1..3).prop_map(|xs| {
            Param::from(Pattern::slowcat(
                xs.into_iter().map(Pattern::atom).collect(),
            ))
        }),
    ]
}

/// Random ASTs in the canonical shape the parser produces.
fn mini_ast() -> impl Strategy<Value = Pattern> {
    leaf().prop_recursive(4, 32, 4, |inner| {
        prop_oneof![
            prop::collection::vec(inner.clone(), 2..4).prop_flat_map(|children| {
                let n = children.len();
                weights(n).prop_map(move |weights| Pattern::Seq {
                    id: None,
                    children: children.clone(),
                    weights,
                })
            }),
            prop::collection::vec(inner.clone(), 2..3).prop_map(Pattern::stack),
            prop::collection::vec(inner.clone(), 1..3).prop_flat_map(|children| {
                let n = children.len();
                weights(n).prop_map(move |weights| Pattern::Slowcat {
                    id: None,
                    children: children.clone(),
                    weights,
                })
            }),
            (inner.clone(), factor()).prop_map(|(c, f)| c.fast(f)),
            (inner.clone(), factor()).prop_map(|(c, f)| c.slow(f)),
            (inner.clone(), 0u8..=5, 1u8..=8, 0u8..=3)
                .prop_map(|(c, p, s, r)| { c.euclid(f64::from(p), f64::from(s), f64::from(r)) }),
            (inner, prop::sample::select(vec![0.5, 0.3, 0.75]))
                .prop_map(|(c, a)| c.degrade_by(a, Some(0))),
        ]
    })
}

/// The parser numbers `?` seeds in source order (post-order: a step's own `?` comes after its child).
fn renumber_seeds(p: &mut Pattern, next: &mut u64) {
    match p {
        Pattern::DegradeBy { seed, child, .. } => {
            renumber_seeds(child, next);
            *seed = Some(*next);
            *next += 1;
        }
        other => other.for_each_child_mut(&mut |c| renumber_seeds(c, next)),
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(512))]

    #[test]
    fn mini_print_parse_round_trip(mut ast in mini_ast()) {
        renumber_seeds(&mut ast, &mut 0);
        let printed = print_mini(&ast).expect("mini-expressible");
        let parsed = parse_mini(&printed).map_err(|e| TestCaseError::fail(format!("{printed}: {e}")))?;
        prop_assert_eq!(parsed.without_spans(), ast, "printed: {}", printed);
    }

    #[test]
    fn json_round_trip(ast in mini_ast(), tag in "[a-z]{1,6}") {
        let ast = Pattern::source("s", ast).control("gain", 0.5).with_id(tag);
        let json = to_json(&ast).unwrap();
        prop_assert_eq!(from_json(&json).unwrap(), ast);
    }

    #[test]
    fn code_printer_embeds_the_mini_string(mut ast in mini_ast()) {
        renumber_seeds(&mut ast, &mut 0);
        let code = print_code(&Pattern::source("s", ast.clone()));
        let mini = print_mini(&ast).unwrap();
        prop_assert_eq!(code, format!("s({})", serde_json::to_string(&mini).unwrap()));
    }
}

#[test]
fn numbers_survive_printing() {
    let p = Pattern::seq(vec![
        Pattern::atom(0.1),
        Pattern::atom(-0.0),
        Pattern::atom(1e-3),
    ]);
    let printed = print_mini(&p).unwrap();
    assert_eq!(parse_mini(&printed).unwrap().without_spans(), p);
    assert!(matches!(
        parse_mini("1e3").unwrap(),
        Pattern::Atom { value: Scalar::Num(x), .. } if x == 1000.0
    ));
}
