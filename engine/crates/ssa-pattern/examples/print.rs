//! Parses a mini-notation string and prints the events of two cycles.
//!
//! `cargo run -p ssa-pattern --example print -- "bd*2 [~ sd] <hh hh*2>"`

use ssa_pattern::{Fraction, onsets, parse_mini};

fn main() {
    let src = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "bd*2 [~ sd] <hh hh*2>".to_owned());
    let pattern = match parse_mini(&src) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("{src}\n{}^ {e}", " ".repeat(e.span.start));
            std::process::exit(1);
        }
    };
    for hap in onsets(&pattern, Fraction::ZERO, Fraction::from_int(2)) {
        let Some(whole) = hap.whole else { continue };
        let value: Vec<String> = hap.value.iter().map(|(k, v)| format!("{k}={v}")).collect();
        let chars: Vec<&str> = hap
            .locations
            .iter()
            .filter_map(|s| src.get(s.start..s.end))
            .collect();
        println!(
            "[{} – {})  {}  ({})",
            whole.begin,
            whole.end,
            value.join(" "),
            chars.join(",")
        );
    }
}
