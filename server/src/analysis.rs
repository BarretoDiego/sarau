//! Audio analysis through the Sarau engine (`ssa-media` decode + `ssa-analysis`), the very same
//! code the clients run. Compiled only with the `analysis` feature (default); without it, jobs end
//! as `skipped` and the catalog still works (no BPM/key/peaks).

use std::path::Path;

use serde_json::Value;

/// Analyzer identifier stored with every result (cache key for re-analysis).
pub const ANALYZER: &str = "ssa-analysis/0.1";

/// Result of analysing one audio file.
#[derive(Debug, Clone, Default)]
pub struct AnalysisOutcome {
    /// Duration in milliseconds.
    pub duration_ms: Option<i64>,
    /// Decoded sample rate.
    pub sample_rate: Option<i64>,
    /// Tempo, when a beatgrid was found.
    pub bpm: Option<f64>,
    /// Beatgrid confidence 0..1.
    pub bpm_confidence: Option<f64>,
    /// Key tonic in sharp notation (`A`, `F#`).
    pub key_tonic: Option<String>,
    /// `major` / `minor`.
    pub key_scale: Option<String>,
    /// Camelot code (`8A`).
    pub key_camelot: Option<String>,
    /// Key confidence 0..1.
    pub key_confidence: Option<f64>,
    /// Integrated loudness (LUFS).
    pub lufs: Option<f64>,
    /// True peak (dBTP).
    pub true_peak_dbtp: Option<f64>,
    /// Multiband waveform peaks + beatgrid as JSON (stored as a blob, served by `/peaks`).
    pub peaks: Option<Value>,
}

/// Whether this build can analyse audio.
pub const ENABLED: bool = cfg!(feature = "analysis");

/// Splits a key name such as `"A minor"`, `"F# major"`, `"Am"` or `"Bbm"` into tonic and scale.
pub fn split_key_name(name: &str) -> Option<(String, String)> {
    let name = name.trim();
    let mut chars = name.chars();
    let letter = chars.next()?.to_ascii_uppercase();
    if !('A'..='G').contains(&letter) {
        return None;
    }
    let mut tonic = letter.to_string();
    let rest: String = chars.collect();
    let rest = match rest.chars().next() {
        Some('#' | '♯') => {
            tonic.push('#');
            rest.chars().skip(1).collect::<String>()
        }
        Some('b' | '♭') => {
            tonic = flat_to_sharp(letter);
            rest.chars().skip(1).collect::<String>()
        }
        _ => rest,
    };
    let r = rest.trim().to_ascii_lowercase();
    let scale = if r.starts_with("min") || r == "m" || r.starts_with("m ") {
        "minor"
    } else {
        "major"
    };
    Some((tonic, scale.to_string()))
}

fn flat_to_sharp(letter: char) -> String {
    match letter {
        'A' => "G#",
        'B' => "A#",
        'C' => "B",
        'D' => "C#",
        'E' => "D#",
        'F' => "E",
        _ => "F#",
    }
    .to_string()
}

/// Normalises a key query (`a`, `F#`, `Gb`) to the stored sharp tonic.
pub fn normalize_tonic(q: &str) -> Option<String> {
    split_key_name(q).map(|(t, _)| t)
}

/// Decodes and analyses a file.
#[cfg(feature = "analysis")]
pub fn analyze_file(path: &Path) -> Result<AnalysisOutcome, String> {
    use serde_json::json;

    let buffer = ssa_media::decode_file(path).map_err(|e| format!("decode failed: {e}"))?;
    let analysis = ssa_analysis::analyze_track(&buffer);

    let duration_secs = analysis.duration_secs;
    let mut out = AnalysisOutcome {
        duration_ms: Some((duration_secs * 1000.0).round() as i64),
        sample_rate: Some(i64::from(buffer.sample_rate)),
        lufs: analysis.loudness_lufs,
        true_peak_dbtp: Some(f64::from(analysis.true_peak_dbtp)),
        ..Default::default()
    };
    let mut beatgrid = Value::Null;
    if let Some(bg) = &analysis.beatgrid {
        out.bpm = Some(bg.bpm);
        out.bpm_confidence = Some(f64::from(bg.confidence));
        beatgrid = json!({
            "bpm": bg.bpm,
            "firstBeatSecs": bg.first_beat_secs,
            "beatsSecs": bg.beats_secs,
            "downbeatsSecs": bg.downbeats_secs,
            "confidence": bg.confidence,
        });
    }
    if let Some(key) = &analysis.key {
        let name = key.name().to_string();
        if let Some((tonic, scale)) = split_key_name(&name) {
            out.key_tonic = Some(tonic);
            out.key_scale = Some(scale);
        }
        out.key_camelot = Some(key.camelot().to_string());
        out.key_confidence = Some(f64::from(key.confidence));
    }
    let p = &analysis.peaks;
    out.peaks = Some(json!({
        "analyzer": ANALYZER,
        "framesPerBin": p.frames_per_bin,
        "sampleRate": buffer.sample_rate,
        "bins": p.bins,
        "overall": p.overall,
        "beatgrid": beatgrid,
    }));
    Ok(out)
}

/// Without the `analysis` feature nothing can be decoded.
#[cfg(not(feature = "analysis"))]
pub fn analyze_file(_path: &Path) -> Result<AnalysisOutcome, String> {
    Err("analysis feature disabled in this build".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_key_name_should_parse_common_spellings() {
        assert_eq!(
            split_key_name("A minor"),
            Some(("A".into(), "minor".into()))
        );
        assert_eq!(split_key_name("F#"), Some(("F#".into(), "major".into())));
        assert_eq!(split_key_name("Bbm"), Some(("A#".into(), "minor".into())));
    }
}
