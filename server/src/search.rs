//! Free-text search understanding tempo: `loop 120`, `120 bpm`, `bpm 120`, `90-100`.
//!
//! - A range (`90-100`, `90–100`, `90..100`) or a number with `bpm` (`120 bpm`, `120bpm`,
//!   `bpm 120`) becomes a strict BPM filter.
//! - A bare number in the tempo range stays lenient: it matches the name/path **or** a BPM within
//!   [`BPM_TOLERANCE`] (so `kick 120` still finds "Kick 120" and `loop 120` finds loops at 118–124).
//! - Everything else is a word matched against name and path.

/// Relative tolerance around a single tempo (±4 %, half of a DJ's usual ±8 % pitch range).
pub const BPM_TOLERANCE: f64 = 0.04;
/// Numbers outside this range are never read as a tempo (`808`, `01`, `2`).
pub const MIN_QUERY_BPM: f64 = 40.0;
/// See [`MIN_QUERY_BPM`].
pub const MAX_QUERY_BPM: f64 = 300.0;

/// A tempo window `[min, max]`.
pub type BpmRange = (f64, f64);

/// A free-text query split into words and tempo constraints.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ParsedQuery {
    /// Words matched against name/path.
    pub words: Vec<String>,
    /// Strict BPM filter (explicit `bpm` or a range).
    pub bpm: Option<BpmRange>,
    /// Bare numbers: `(text, window)` — matches the text or a BPM in the window.
    pub loose: Vec<(String, BpmRange)>,
}

impl ParsedQuery {
    /// Whether the query mentioned a tempo at all.
    pub fn has_tempo(&self) -> bool {
        self.bpm.is_some() || !self.loose.is_empty()
    }
}

fn tempo(text: &str) -> Option<f64> {
    let value: f64 = text.replace(',', ".").parse().ok()?;
    (value.is_finite() && (MIN_QUERY_BPM..=MAX_QUERY_BPM).contains(&value)).then_some(value)
}

/// `±BPM_TOLERANCE` around a tempo, rounded to tenths.
pub fn window(bpm: f64) -> BpmRange {
    let round = |v: f64| (v * 10.0).round() / 10.0;
    (
        round(bpm * (1.0 - BPM_TOLERANCE)),
        round(bpm * (1.0 + BPM_TOLERANCE)),
    )
}

fn range(token: &str) -> Option<BpmRange> {
    let token = token.trim_end_matches("bpm");
    let (a, b) = token
        .split_once("..")
        .or_else(|| token.split_once('–'))
        .or_else(|| token.split_once('—'))
        .or_else(|| token.split_once('-'))?;
    let (a, b) = (tempo(a)?, tempo(b)?);
    Some((a.min(b), a.max(b)))
}

fn intersect(current: Option<BpmRange>, next: BpmRange) -> BpmRange {
    match current {
        Some((lo, hi)) => (lo.max(next.0), hi.min(next.1)),
        None => next,
    }
}

/// Parses a free-text query (at most `max_words` words/numbers are kept).
pub fn parse_query(text: &str, max_words: usize) -> ParsedQuery {
    let tokens: Vec<String> = text.split_whitespace().map(str::to_lowercase).collect();
    let mut out = ParsedQuery::default();
    let mut i = 0;
    while i < tokens.len() {
        let token = tokens[i].as_str();
        let next = tokens.get(i + 1).map(String::as_str);
        if let Some(r) = range(token) {
            out.bpm = Some(intersect(out.bpm, r));
        } else if let Some(n) = token.strip_suffix("bpm").and_then(tempo) {
            out.bpm = Some(intersect(out.bpm, window(n)));
        } else if let (Some(n), Some("bpm")) = (tempo(token), next) {
            out.bpm = Some(intersect(out.bpm, window(n)));
            i += 1;
        } else if token == "bpm" {
            if let Some(n) = next.and_then(tempo) {
                out.bpm = Some(intersect(out.bpm, window(n)));
                i += 1;
            } else if let Some(r) = next.and_then(range) {
                out.bpm = Some(intersect(out.bpm, r));
                i += 1;
            }
        } else if let Some(n) = tempo(token).filter(|_| token.chars().all(|c| c.is_ascii_digit())) {
            if out.words.len() + out.loose.len() < max_words {
                out.loose.push((token.to_string(), window(n)));
            }
        } else if out.words.len() + out.loose.len() < max_words {
            out.words.push(token.to_string());
        }
        i += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bare_numbers_should_be_lenient_tempo_hints() {
        let q = parse_query("loop 120", 8);
        assert_eq!(q.words, vec!["loop"]);
        assert_eq!(q.bpm, None);
        assert_eq!(q.loose, vec![("120".to_string(), (115.2, 124.8))]);
    }

    #[test]
    fn explicit_bpm_and_ranges_should_be_strict() {
        assert_eq!(parse_query("120 bpm", 8).bpm, Some((115.2, 124.8)));
        assert_eq!(parse_query("120BPM house", 8).words, vec!["house"]);
        assert_eq!(parse_query("bpm 90", 8).bpm, Some((86.4, 93.6)));
        assert_eq!(parse_query("90-100", 8).bpm, Some((90.0, 100.0)));
        assert_eq!(parse_query("100–90 bpm", 8).bpm, Some((90.0, 100.0)));
        assert_eq!(parse_query("bpm 90..100", 8).bpm, Some((90.0, 100.0)));
        assert!(parse_query("90-100", 8).words.is_empty());
    }

    #[test]
    fn non_tempo_numbers_should_stay_words() {
        let q = parse_query("kick 808 01 tr-909", 8);
        assert_eq!(q.words, vec!["kick", "808", "01", "tr-909"]);
        assert!(!q.has_tempo());
        assert_eq!(parse_query("bpm", 8), ParsedQuery::default());
    }

    #[test]
    fn word_limit_should_apply_to_words_and_numbers() {
        let q = parse_query("a b c 120", 3);
        assert_eq!(q.words, vec!["a", "b", "c"]);
        assert!(q.loose.is_empty());
    }
}
