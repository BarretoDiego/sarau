//! Event-level semantics, written from Tidal/Strudel's documented behaviour.
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::float_cmp,
    missing_docs
)]

use ssa_pattern::{
    Fraction, Hap, OutputTarget, Pattern, Scalar, Span, bjorklund, onsets, parse_mini, query,
};

fn fr(n: i64, d: i64) -> Fraction {
    Fraction::new(n, d)
}

fn mini(s: &str) -> Pattern {
    parse_mini(s).unwrap()
}

fn label(h: &Hap) -> String {
    for key in ["value", "s", "note", "n"] {
        if let Some(v) = h.value.get(key) {
            return v.to_string();
        }
    }
    String::new()
}

/// (onset, end, label) of every trigger in `[0, cycles)`.
fn ev(p: &Pattern, cycles: i64) -> Vec<(Fraction, Fraction, String)> {
    let mut v: Vec<_> = onsets(p, Fraction::ZERO, Fraction::from_int(cycles))
        .iter()
        .map(|h| {
            let w = h.whole.unwrap();
            (w.begin, w.end, label(h))
        })
        .collect();
    v.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.2.cmp(&b.2)));
    v
}

fn e(b: (i64, i64), end: (i64, i64), s: &str) -> (Fraction, Fraction, String) {
    (fr(b.0, b.1), fr(end.0, end.1), s.to_owned())
}

fn starts(p: &Pattern, cycles: i64) -> Vec<Fraction> {
    ev(p, cycles).into_iter().map(|x| x.0).collect()
}

#[test]
fn sequence_divides_the_cycle() {
    assert_eq!(
        ev(&mini("bd sd"), 1),
        vec![e((0, 1), (1, 2), "bd"), e((1, 2), (1, 1), "sd")]
    );
}

#[test]
fn alternation_changes_every_cycle() {
    assert_eq!(
        ev(&mini("<a b>"), 3),
        vec![
            e((0, 1), (1, 1), "a"),
            e((1, 1), (2, 1), "b"),
            e((2, 1), (3, 1), "a")
        ]
    );
}

#[test]
fn nested_alternation_keeps_child_cycle_count() {
    let labels: Vec<String> = ev(&mini("<a <b c>>"), 4).into_iter().map(|x| x.2).collect();
    assert_eq!(labels, ["a", "b", "a", "c"]);
    let labels: Vec<String> = ev(&mini("[<a b> c]"), 2).into_iter().map(|x| x.2).collect();
    assert_eq!(labels, ["a", "c", "b", "c"]);
}

#[test]
fn fast_steps_and_rests() {
    assert_eq!(
        ev(&mini("bd*2 [~ sd]"), 1),
        vec![
            e((0, 1), (1, 4), "bd"),
            e((1, 4), (1, 2), "bd"),
            e((3, 4), (1, 1), "sd")
        ]
    );
}

#[test]
fn slow_step_spans_cycles() {
    assert_eq!(ev(&mini("bd/2"), 2), vec![e((0, 1), (2, 1), "bd")]);
    // The second cycle only sees a non-onset fragment.
    let frags = query(&mini("bd/2"), Fraction::ONE, Fraction::from_int(2));
    assert_eq!(frags.len(), 1);
    assert!(!frags[0].has_onset());
}

#[test]
fn euclid_three_eight() {
    assert_eq!(
        ev(&mini("bd(3,8)"), 1),
        vec![
            e((0, 1), (1, 8), "bd"),
            e((3, 8), (1, 2), "bd"),
            e((3, 4), (7, 8), "bd")
        ]
    );
}

#[test]
fn euclid_rotation_rotates_left() {
    // x..x..x. rotated left by 2 → .x..x.x.
    assert_eq!(
        starts(&mini("bd(3,8,2)"), 1),
        vec![fr(1, 8), fr(1, 2), fr(3, 4)]
    );
}

#[test]
fn euclid_patterned_pulses_and_negative() {
    assert_eq!(ev(&mini("bd(<3 5>,8)"), 2).len(), 8);
    // Negative pulses invert: .xx.xx.x
    assert_eq!(starts(&mini("bd(-3,8)"), 1).len(), 5);
}

#[test]
fn euclid_samples_child_values() {
    // Strudel `struct` semantics: each pulse takes the child's value at that time.
    let labels: Vec<String> = ev(&mini("[bd sd](3,8)"), 1)
        .into_iter()
        .map(|x| x.2)
        .collect();
    assert_eq!(labels, ["bd", "bd", "sd"]);
}

#[test]
fn bjorklund_matches_tidal() {
    let show = |p, s| {
        bjorklund(p, s)
            .iter()
            .map(|b| if *b { 'x' } else { '.' })
            .collect::<String>()
    };
    assert_eq!(show(3, 8), "x..x..x.");
    assert_eq!(show(5, 8), "x.xx.xx.");
    assert_eq!(show(2, 5), "x.x..");
    assert_eq!(show(3, 4), "xxx.");
    assert_eq!(show(4, 12), "x..x..x..x..");
    assert_eq!(show(7, 16), "x..x.x.x..x.x.x.");
    assert_eq!(show(0, 4), "....");
    assert_eq!(show(9, 4), "xxxx");
}

#[test]
fn stack_layers() {
    assert_eq!(
        ev(&mini("[bd, hh*2]"), 1),
        vec![
            e((0, 1), (1, 1), "bd"),
            e((0, 1), (1, 2), "hh"),
            e((1, 2), (1, 1), "hh")
        ]
    );
}

#[test]
fn weights() {
    assert_eq!(
        ev(&mini("bd@3 sd"), 1),
        vec![e((0, 1), (3, 4), "bd"), e((3, 4), (1, 1), "sd")]
    );
    assert_eq!(ev(&mini("bd _ _ sd"), 1), ev(&mini("bd@3 sd"), 1));
    // Weighted alternation: a lasts two cycles.
    let labels: Vec<String> = ev(&mini("<a@2 b>"), 3).into_iter().map(|x| x.2).collect();
    assert_eq!(labels, ["a", "b"]);
    assert_eq!(ev(&mini("<a@2 b>"), 3)[0].1, Fraction::from_int(2));
}

#[test]
fn replicate() {
    assert_eq!(
        ev(&mini("bd!3 sd"), 1),
        vec![
            e((0, 1), (1, 4), "bd"),
            e((1, 4), (1, 2), "bd"),
            e((1, 2), (3, 4), "bd"),
            e((3, 4), (1, 1), "sd")
        ]
    );
    assert_eq!(ev(&mini("bd ! sd"), 1).len(), 3);
}

#[test]
fn degrade_is_deterministic_and_window_independent() {
    let p = mini("bd? sd");
    let whole = ev(&p, 64);
    assert_eq!(whole, ev(&p, 64));
    let sd = whole.iter().filter(|x| x.2 == "sd").count();
    let bd = whole.iter().filter(|x| x.2 == "bd").count();
    assert_eq!(sd, 64);
    assert!((20..=44).contains(&bd), "kept {bd}/64");
    // Same events when queried in odd-sized pieces.
    let mut pieces = Vec::new();
    let mut t = Fraction::ZERO;
    while t < Fraction::from_int(64) {
        let next = (t + fr(3, 7)).min(Fraction::from_int(64));
        pieces.extend(
            onsets(&p, t, next)
                .iter()
                .map(|h| (h.whole.unwrap().begin, label(h))),
        );
        t = next;
    }
    let expected: Vec<_> = whole.iter().map(|x| (x.0, x.2.clone())).collect();
    assert_eq!(pieces, expected);
}

#[test]
fn degrade_amount_and_seeds() {
    let kept = |src: &str| ev(&mini(src), 200).len();
    let light = kept("a?0.1");
    let heavy = kept("a?0.9");
    assert!(light > 160 && heavy < 40, "{light} {heavy}");
    // Two `?` in one string use different seeds, so they drop different cycles.
    let both = ev(&mini("[a?, b?]"), 64);
    let a: Vec<_> = both.iter().filter(|x| x.2 == "a").map(|x| x.0).collect();
    let b: Vec<_> = both.iter().filter(|x| x.2 == "b").map(|x| x.0).collect();
    assert_ne!(a, b);
}

#[test]
fn fast_alternation() {
    let expected: Vec<_> = (0..2)
        .flat_map(|c| {
            [
                e((2 * c, 2), (2 * c + 1, 2), "bd"),
                e((2 * c + 1, 2), (2 * c + 2, 2), "sd"),
            ]
        })
        .collect();
    assert_eq!(ev(&mini("<bd sd>*2"), 2), expected);
}

#[test]
fn patterned_fast_factor() {
    let counts: Vec<usize> = (0..2)
        .map(|c| {
            onsets(
                &mini("bd*<2 3>"),
                Fraction::from_int(c),
                Fraction::from_int(c + 1),
            )
            .len()
        })
        .collect();
    assert_eq!(counts, [2, 3]);
    let p = mini("a b").fast(mini("<1 2>"));
    assert_eq!(ev(&p, 2).len(), 2 + 4);
    assert_eq!(starts(&p, 2)[2..], [fr(1, 1), fr(5, 4), fr(3, 2), fr(7, 4)]);
}

#[test]
fn dot_grouping() {
    assert_eq!(
        ev(&mini("bd . hh hh"), 1),
        vec![
            e((0, 1), (1, 2), "bd"),
            e((1, 2), (3, 4), "hh"),
            e((3, 4), (1, 1), "hh")
        ]
    );
}

#[test]
fn note_names_become_midi() {
    let p = Pattern::source("note", mini("c3 e3 g3 c#4 eb2"));
    let notes: Vec<f64> = onsets(&p, Fraction::ZERO, Fraction::ONE)
        .iter()
        .map(|h| h.value["note"].as_f64().unwrap())
        .collect();
    assert_eq!(notes, [48.0, 52.0, 55.0, 61.0, 39.0]);
}

#[test]
fn numbers_and_sound_index() {
    let labels: Vec<String> = ev(&mini("0 -2 1.5"), 1).into_iter().map(|x| x.2).collect();
    assert_eq!(labels, ["0", "-2", "1.5"]);
    let h = &onsets(
        &Pattern::source("s", mini("bd:3")),
        Fraction::ZERO,
        Fraction::ONE,
    )[0];
    assert_eq!(h.value["s"], Scalar::from("bd"));
    assert_eq!(h.value["n"], Scalar::Num(3.0));
}

#[test]
fn rev_ply_early_late() {
    let labels = |p: &Pattern| ev(p, 1).into_iter().map(|x| x.2).collect::<Vec<_>>();
    assert_eq!(labels(&mini("a b c").rev()), ["c", "b", "a"]);
    assert_eq!(
        starts(&mini("a [b c]").rev(), 1),
        [fr(0, 1), fr(1, 4), fr(1, 2)]
    );
    assert_eq!(
        ev(&mini("a b").ply(2.0), 1),
        vec![
            e((0, 1), (1, 4), "a"),
            e((1, 4), (1, 2), "a"),
            e((1, 2), (3, 4), "b"),
            e((3, 4), (1, 1), "b")
        ]
    );
    assert_eq!(ev(&mini("a b").ply(mini("<1 3>")), 2).len(), 2 + 6);
    assert_eq!(
        ev(&mini("a b").early(0.25), 1),
        vec![e((1, 4), (3, 4), "b"), e((3, 4), (5, 4), "a")]
    );
    assert_eq!(
        ev(&mini("a b").late(0.25), 1),
        vec![e((1, 4), (3, 4), "a"), e((3, 4), (5, 4), "b")]
    );
    assert_eq!(starts(&mini("a b").fast(-1.0), 1), [fr(0, 1), fr(1, 2)]);
    assert_eq!(labels(&mini("a b").fast(-1.0)), ["b", "a"]);
}

#[test]
fn every_applies_on_multiples_of_n() {
    let p = mini("a b").every(3.0, Pattern::func(Pattern::arg().fast(2.0)));
    let counts: Vec<usize> = (0..4)
        .map(|c| onsets(&p, Fraction::from_int(c), Fraction::from_int(c + 1)).len())
        .collect();
    assert_eq!(counts, [4, 2, 2, 4]);
    let r = mini("a b").every(2.0, Pattern::func(Pattern::arg().rev()));
    let labels: Vec<String> = ev(&r, 2).into_iter().map(|x| x.2).collect();
    assert_eq!(labels, ["b", "a", "a", "b"]);
}

#[test]
fn off_stacks_shifted_transformed_copy() {
    let p = Pattern::source("s", mini("a b"))
        .off(0.25, Pattern::func(Pattern::arg().control("gain", 0.5)));
    let haps = onsets(&p, Fraction::ZERO, Fraction::ONE);
    let got: Vec<(Fraction, String, Option<f64>)> = haps
        .iter()
        .map(|h| {
            (
                h.onset(),
                label(h),
                h.value.get("gain").and_then(Scalar::as_f64),
            )
        })
        .collect();
    assert_eq!(
        got,
        vec![
            (fr(0, 1), "a".into(), None),
            (fr(1, 4), "a".into(), Some(0.5)),
            (fr(1, 2), "b".into(), None),
            (fr(3, 4), "b".into(), Some(0.5)),
        ]
    );
}

#[test]
fn struct_takes_structure_from_mask() {
    let p = Pattern::source("s", mini("bd")).structure(mini("t ~ t t"));
    assert_eq!(
        ev(&p, 1),
        vec![
            e((0, 1), (1, 4), "bd"),
            e((1, 2), (3, 4), "bd"),
            e((3, 4), (1, 1), "bd")
        ]
    );
    let zeros = Pattern::source("s", mini("bd")).structure(mini("1 0 1 0"));
    assert_eq!(starts(&zeros, 1), [fr(0, 1), fr(1, 2)]);
}

#[test]
fn controls_sample_value_patterns() {
    let p = Pattern::source("s", mini("bd*2")).control("gain", mini("<0.8 1>"));
    let gains: Vec<f64> = onsets(&p, Fraction::ZERO, Fraction::from_int(2))
        .iter()
        .map(|h| h.value["gain"].as_f64().unwrap())
        .collect();
    assert_eq!(gains, [0.8, 0.8, 1.0, 1.0]);
    // Structure comes from the left: a value change inside an event only fragments it.
    let q = Pattern::source("s", mini("bd")).control("gain", mini("0.5 1"));
    let trig = onsets(&q, Fraction::ZERO, Fraction::ONE);
    assert_eq!(trig.len(), 1);
    assert_eq!(trig[0].value["gain"], Scalar::Num(0.5));
    assert_eq!(query(&q, Fraction::ZERO, Fraction::ONE).len(), 2);
    // Constant control as a source.
    let c = Pattern::source("n", 3.0);
    assert_eq!(
        onsets(&c, Fraction::ZERO, Fraction::ONE)[0].value["n"],
        Scalar::Num(3.0)
    );
}

#[test]
fn output_tags_events() {
    let p = Pattern::source("s", mini("bd")).output(OutputTarget::Pads { bank: 2 });
    let h = &onsets(&p, Fraction::ZERO, Fraction::ONE)[0];
    assert_eq!(h.value["out"], Scalar::from("pads"));
    assert_eq!(h.value["outId"], Scalar::Num(2.0));
    let t = Pattern::source("s", mini("bd")).output(OutputTarget::Track {
        name: "Beat 1".into(),
    });
    assert_eq!(
        onsets(&t, Fraction::ZERO, Fraction::ONE)[0].value["outId"],
        Scalar::from("Beat 1")
    );
}

#[test]
fn locations_point_at_source_characters() {
    let src = "bd*2 [~ sd]";
    let p = mini(src);
    let spans: Vec<Vec<Span>> = onsets(&p, Fraction::ZERO, Fraction::ONE)
        .into_iter()
        .map(|h| h.locations)
        .collect();
    assert_eq!(
        spans,
        vec![
            vec![Span::new(0, 2)],
            vec![Span::new(0, 2)],
            vec![Span::new(8, 10)]
        ]
    );
    // Patterned factor characters are reported too.
    let h = &onsets(&mini("bd*<2 3>"), Fraction::ZERO, Fraction::ONE)[0];
    assert_eq!(h.locations, vec![Span::new(0, 2), Span::new(4, 5)]);
}

#[test]
fn queries_split_anywhere_give_the_same_onsets() {
    let p = Pattern::source("s", mini("bd*2 [~ sd] <hh*3 [hh hh?]> cp(3,8,1)"))
        .every(3.0, Pattern::func(Pattern::arg().rev()))
        .off(0.125, Pattern::func(Pattern::arg().ply(2.0)))
        .control("gain", mini("<0.8 1 0.6>"))
        .slow(1.5);
    let full: Vec<_> = onsets(&p, Fraction::ZERO, Fraction::from_int(12));
    let mut parts = Vec::new();
    let mut t = Fraction::ZERO;
    let step = fr(5, 13);
    while t < Fraction::from_int(12) {
        let next = (t + step).min(Fraction::from_int(12));
        parts.extend(onsets(&p, t, next));
        t = next;
    }
    let key = |h: &Hap| (h.whole.unwrap(), format!("{:?}", h.value));
    let mut a: Vec<_> = full.iter().map(key).collect();
    let mut b: Vec<_> = parts.iter().map(key).collect();
    let order = |x: &(ssa_pattern::TimeSpan, String), y: &(ssa_pattern::TimeSpan, String)| {
        (x.0.begin, x.0.end, &x.1).cmp(&(y.0.begin, y.0.end, &y.1))
    };
    a.sort_by(order);
    b.sort_by(order);
    assert!(a.len() > 50);
    assert_eq!(a, b);
}
