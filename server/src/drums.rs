//! Drum piece inference (`docs/instrument-zones.md` §1, `piece`): drum SFZ files rarely follow the
//! GM map, so each zone's piece is deduced from the sample path (English and pt-BR words, CamelCase
//! folder names such as `KdrumL`, `HihatClosed`, `Tom3`), with the GM note as the fallback.

/// Pieces a zone can be tagged with.
pub const PIECES: &[&str] = &[
    "kick",
    "snare",
    "closedHat",
    "openHat",
    "floorTom",
    "rackTom",
    "clap",
    "crash",
    "ride",
    "other",
];

/// First pass: a definite piece, or a tom whose kind depends on the other toms.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Guess {
    Piece(&'static str),
    Tom(Option<u32>),
    Unknown,
}

fn fold(s: &str) -> String {
    s.chars()
        .flat_map(char::to_lowercase)
        .map(|c| match c {
            'á' | 'à' | 'â' | 'ã' => 'a',
            'é' | 'ê' => 'e',
            'í' => 'i',
            'ó' | 'ô' | 'õ' => 'o',
            'ú' | 'ü' => 'u',
            'ç' => 'c',
            c => c,
        })
        .collect()
}

/// GM percussion map (channel 10). Side stick (37) stands in for the clap.
pub fn gm_piece(note: u8) -> Option<&'static str> {
    Some(match note {
        35 | 36 => "kick",
        37 | 39 => "clap",
        38 | 40 => "snare",
        42 | 44 => "closedHat",
        46 => "openHat",
        41 | 43 => "floorTom",
        45 | 47 | 48 | 50 => "rackTom",
        49 | 52 | 55 | 57 => "crash",
        51 | 53 | 59 => "ride",
        _ => return None,
    })
}

/// Number right after `tom` in a token (`tom3` → 3, `tom_2` handled by the token split).
fn tom_number(tokens: &[&str], text: &str) -> Option<u32> {
    for t in tokens {
        if let Some(rest) = t.strip_prefix("tom") {
            let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
            if !digits.is_empty() {
                return digits.parse().ok();
            }
        }
    }
    // `tom 2` / `tom_2`
    let idx = text.find("tom")?;
    let digits: String = text[idx + 3..]
        .trim_start_matches([' ', '_', '-'])
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    digits.parse().ok()
}

fn guess(sample: &str) -> Guess {
    let text = fold(&sample.replace('\\', "/"));
    let tokens: Vec<&str> = text
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|t| !t.is_empty())
        .collect();
    let has = |w: &str| text.contains(w);
    let tok = |w: &str| tokens.contains(&w);

    if has("clap")
        || has("palma")
        || has("rimshot")
        || has("sidestick")
        || has("side stick")
        || has("crossstick")
        || has("cross stick")
        || tok("rim")
        || tok("aro")
    {
        return Guess::Piece("clap");
    }
    let hat = has("hihat")
        || has("hi-hat")
        || has("hi hat")
        || has("chimbal")
        || tok("hh")
        || tok("hat")
        || tok("chh")
        || tok("ohh");
    if hat {
        let open = has("open") || has("aberto") || tok("ohh");
        return Guess::Piece(if open { "openHat" } else { "closedHat" });
    }
    if has("kick")
        || has("kdrum")
        || has("bumbo")
        || has("bombo")
        || has("bassdrum")
        || has("bass drum")
        || tok("bd")
        || tok("kik")
    {
        return Guess::Piece("kick");
    }
    if has("snare") || has("caixa") || tok("sd") {
        return Guess::Piece("snare");
    }
    if has("surdo") || has("floortom") || has("floor tom") {
        return Guess::Piece("floorTom");
    }
    if has("racktom") || has("rack tom") {
        return Guess::Piece("rackTom");
    }
    if tokens.iter().any(|t| t.starts_with("tom")) {
        if has("floor") || has("chao") || tok("low") || tok("lo") {
            return Guess::Piece("floorTom");
        }
        if has("rack") || tok("high") || tok("hi") || tok("mid") || has("alto") || has("medio") {
            return Guess::Piece("rackTom");
        }
        return Guess::Tom(tom_number(&tokens, &text));
    }
    if has("crash") || has("china") || has("splash") || has("ataque") {
        return Guess::Piece("crash");
    }
    if has("ride") || has("conducao") {
        return Guess::Piece("ride");
    }
    if has("prato") || has("cymbal") {
        return Guess::Piece("crash");
    }
    Guess::Unknown
}

/// Pieces for a drum instrument's zones, given each zone's sample path (as written in the SFZ) and
/// lowest key. Numbered toms without floor/rack words: the highest numbers are floor toms (the top
/// half, at least one when there are two or more), the rest rack toms.
pub fn pieces(zones: &[(&str, u8)]) -> Vec<&'static str> {
    let guesses: Vec<Guess> = zones.iter().map(|(s, _)| guess(s)).collect();
    let mut numbers: Vec<u32> = guesses
        .iter()
        .filter_map(|g| match g {
            Guess::Tom(Some(n)) => Some(*n),
            _ => None,
        })
        .collect();
    numbers.sort_unstable();
    numbers.dedup();
    let floor_from = match numbers.len() {
        0 | 1 => usize::MAX,
        n => n - (n / 2).max(1),
    };
    guesses
        .iter()
        .zip(zones)
        .map(|(g, (_, key))| match g {
            Guess::Piece(p) => p,
            Guess::Tom(Some(n)) => {
                let rank = numbers.iter().position(|x| x == n).unwrap_or(0);
                if rank >= floor_from {
                    "floorTom"
                } else {
                    "rackTom"
                }
            }
            Guess::Tom(None) => gm_piece(*key)
                .filter(|p| matches!(*p, "floorTom" | "rackTom"))
                .unwrap_or("rackTom"),
            Guess::Unknown => gm_piece(*key).unwrap_or("other"),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn one(sample: &str, key: u8) -> &'static str {
        pieces(&[(sample, key)])[0]
    }

    #[test]
    fn words_should_map_to_pieces_in_english_and_portuguese() {
        assert_eq!(one("samples/KdrumL/4-KdrumL.flac", 48), "kick");
        assert_eq!(one("Bumbo/forte 1.wav", 0), "kick");
        assert_eq!(one("samples/Snare1/3-Snare1.flac", 50), "snare");
        assert_eq!(one("Caixa\\aro 2.wav", 0), "clap");
        assert_eq!(one("Kit/Snare Rim.wav", 0), "clap");
        assert_eq!(
            one("samples/HihatClosed/1-HihatClosed.flac", 52),
            "closedHat"
        );
        assert_eq!(one("samples/HihatOpen/1-HihatOpen.flac", 53), "openHat");
        assert_eq!(one("chimbal aberto.wav", 0), "openHat");
        assert_eq!(one("Chimbal/pedal.wav", 0), "closedHat");
        assert_eq!(one("samples/China/1-China.flac", 60), "crash");
        assert_eq!(one("samples/CrashL/2-CrashL.flac", 58), "crash");
        assert_eq!(one("Prato de condução.wav", 0), "ride");
        assert_eq!(one("samples/RideLBell/1-RideLBell.flac", 55), "ride");
        assert_eq!(one("Surdo.wav", 0), "floorTom");
        assert_eq!(one("Tom floor.wav", 0), "floorTom");
        assert_eq!(one("Tom Hi.wav", 0), "rackTom");
        assert_eq!(one("Palmas/clap 1.wav", 0), "clap");
        assert_eq!(one("perc/cowbell.wav", 90), "other");
    }

    #[test]
    fn unknown_names_should_fall_back_to_gm_notes() {
        assert_eq!(one("a.wav", 36), "kick");
        assert_eq!(one("a.wav", 37), "clap");
        assert_eq!(one("a.wav", 42), "closedHat");
        assert_eq!(one("a.wav", 46), "openHat");
        assert_eq!(one("a.wav", 43), "floorTom");
        assert_eq!(one("a.wav", 48), "rackTom");
        assert_eq!(one("a.wav", 57), "crash");
        assert_eq!(one("a.wav", 51), "ride");
        assert_eq!(one("a.wav", 80), "other");
        assert_eq!(one("toms/tom.wav", 41), "floorTom");
        assert_eq!(one("toms/tom.wav", 70), "rackTom");
    }

    #[test]
    fn numbered_toms_should_split_into_rack_and_floor() {
        let zones = [
            ("samples/Tom1/1-Tom1.flac", 61),
            ("samples/Tom2/1-Tom2.flac", 62),
            ("samples/Tom3/1-Tom3.flac", 63),
            ("samples/Tom4/1-Tom4.flac", 64),
            ("samples/Tom4/2-Tom4.flac", 64),
        ];
        assert_eq!(
            pieces(&zones),
            vec!["rackTom", "rackTom", "floorTom", "floorTom", "floorTom"]
        );
        let two = [("tom_1.wav", 0), ("tom_2.wav", 0)];
        assert_eq!(pieces(&two), vec!["rackTom", "floorTom"]);
        assert_eq!(pieces(&[("Tom 1.wav", 0)]), vec!["rackTom"]);
        assert!(PIECES.contains(&one("x.wav", 0)));
    }
}
