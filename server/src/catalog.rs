//! Catalog domain: item classification, insertion, analysis job queueing and JSON views.

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::{json, Value};

use crate::db::next_seq;
use crate::util::{extension_of, iso, new_id, now_ms, slugify, stem_of};

/// Allowed item types (sound-library.md §4).
pub const ITEM_TYPES: &[&str] = &[
    "sample",
    "loop",
    "kit",
    "instrument",
    "preset",
    "ir",
    "midi",
    "kontakt",
];

/// Pack licenses accepted at import (sound-library.md §5.4).
pub const LICENSES: &[&str] = &["cc0", "cc-by", "royalty-free", "personal", "unknown"];

/// How a file found in an import is handled.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Classified {
    /// Item type.
    pub item_type: &'static str,
    /// Whether it is decodable audio (gets an analysis job).
    pub audio: bool,
    /// Warnings stored on the item.
    pub warnings: Vec<String>,
}

const AUDIO_EXTS: &[&str] = &["wav", "aif", "aiff", "flac", "mp3", "ogg", "oga"];

/// Classifies a relative path. `None` means "not a library file" (readme, artwork, …).
pub fn classify(rel_path: &str) -> Option<Classified> {
    let lower = rel_path.to_ascii_lowercase();
    if lower
        .split('/')
        .any(|c| c.starts_with('.') || c == "__macosx")
    {
        return None;
    }
    let ext = extension_of(&lower)?;
    let in_dir = |d: &str| lower.split('/').rev().skip(1).any(|c| c == d);
    let (item_type, audio, warning) = if AUDIO_EXTS.contains(&ext.as_str()) {
        if in_dir("ir") || in_dir("irs") || lower.contains("impulse") {
            ("ir", true, None)
        } else if lower.contains("loop") || in_dir("loops") {
            ("loop", true, None)
        } else {
            ("sample", true, None)
        }
    } else {
        match ext.as_str() {
            "sfz" | "sf2" | "sf3" | "dspreset" | "ssinst" => (
                "instrument",
                false,
                Some("instrument normalization to .ssinst is not implemented yet (P2)"),
            ),
            "vstpreset" | "clap-preset" | "aupreset" | "fxp" | "fxb" => ("preset", false, None),
            "mid" | "midi" => ("midi", false, None),
            "nki" | "nkm" | "nkb" | "nkc" | "nkx" | "nicnt" => (
                "kontakt",
                false,
                Some("Kontakt formats are stored and catalogued only (no native playback)"),
            ),
            _ => return None,
        }
    };
    Some(Classified {
        item_type,
        audio,
        warnings: warning.map(|w| vec![w.to_string()]).unwrap_or_default(),
    })
}

/// Tags derived from the folder structure (`Loops/Keys/x.wav` → `loops`, `keys`).
pub fn tags_from_path(rel_path: &str) -> Vec<String> {
    let parts: Vec<&str> = rel_path.split('/').collect();
    let mut tags: Vec<String> = parts[..parts.len().saturating_sub(1)]
        .iter()
        .map(|p| slugify(p))
        .filter(|t| t != "pack")
        .collect();
    tags.sort();
    tags.dedup();
    tags
}

/// Pack metadata used when creating or reusing a pack.
#[derive(Debug, Clone)]
pub struct PackMeta {
    /// Display name.
    pub name: String,
    /// Author.
    pub author: Option<String>,
    /// License id from [`LICENSES`].
    pub license: String,
    /// Attribution text (CC-BY).
    pub attribution: Option<String>,
    /// Visible to friend devices.
    pub share_with_friends: bool,
}

/// Finds a pack by slug or creates it. Returns its id.
pub fn ensure_pack(conn: &Connection, meta: &PackMeta, owner: &str) -> rusqlite::Result<String> {
    let slug = slugify(&meta.name);
    if let Some(id) = conn
        .query_row("SELECT id FROM packs WHERE slug = ?1", [&slug], |r| {
            r.get(0)
        })
        .optional()?
    {
        return Ok(id);
    }
    let id = new_id("pck");
    let now = now_ms();
    // Without a declared license a pack is never shared with friends (§5.4).
    let share = meta.share_with_friends && meta.license != "unknown" && meta.license != "personal";
    conn.execute(
        "INSERT INTO packs (id, slug, name, author, license, attribution, share_with_friends, owner_user_id, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)",
        params![id, slug, meta.name, meta.author, meta.license, meta.attribution, share, owner, now],
    )?;
    Ok(id)
}

/// A file ready to be catalogued (already in the blob store).
#[derive(Debug, Clone)]
pub struct NewItem {
    /// Relative path inside the pack.
    pub path: String,
    /// Content hash.
    pub sha256: String,
    /// Size in bytes.
    pub size: u64,
    /// Classification.
    pub class: Classified,
    /// Extra tags.
    pub tags: Vec<String>,
}

/// Inserts or updates an item (unique by pack + path) and queues analysis for audio.
/// Returns `(item_id, job_id)`.
pub fn upsert_item(
    conn: &Connection,
    pack_id: &str,
    item: &NewItem,
    import_id: Option<&str>,
) -> rusqlite::Result<(String, Option<String>)> {
    let now = now_ms();
    let seq = next_seq(conn)?;
    let status = if item.class.audio {
        "pending"
    } else {
        "unsupported"
    };
    let warnings = serde_json::to_string(&item.class.warnings).unwrap_or_else(|_| "[]".into());
    let id: String = conn.query_row(
        "INSERT INTO items (id, pack_id, type, name, path, sha256, size, container, analysis_status, warnings, created_at, updated_at, seq)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11, ?12)
         ON CONFLICT (pack_id, path) DO UPDATE SET
            type = excluded.type, sha256 = excluded.sha256, size = excluded.size,
            container = excluded.container, analysis_status = excluded.analysis_status,
            analysis_error = NULL, warnings = excluded.warnings, updated_at = excluded.updated_at,
            seq = excluded.seq, deleted = 0
         RETURNING id",
        params![
            new_id("itm"),
            pack_id,
            item.class.item_type,
            stem_of(&item.path),
            item.path,
            item.sha256,
            i64::try_from(item.size).unwrap_or(i64::MAX),
            extension_of(&item.path),
            status,
            warnings,
            now,
            seq
        ],
        |r| r.get(0),
    )?;
    conn.execute("DELETE FROM item_tags WHERE item_id = ?1", [&id])?;
    let mut tags = tags_from_path(&item.path);
    tags.push(item.class.item_type.to_string());
    tags.extend(item.tags.iter().cloned());
    for tag in tags {
        conn.execute(
            "INSERT OR IGNORE INTO item_tags (item_id, tag) VALUES (?1, ?2)",
            params![id, tag],
        )?;
    }
    let job = if item.class.audio {
        Some(enqueue_analysis(conn, &id, import_id)?)
    } else {
        None
    };
    Ok((id, job))
}

/// Queues an `analyze` job for an item.
pub fn enqueue_analysis(
    conn: &Connection,
    item_id: &str,
    import_id: Option<&str>,
) -> rusqlite::Result<String> {
    let id = new_id("job");
    conn.execute(
        "INSERT INTO jobs (id, kind, item_id, import_id, status, created_at) VALUES (?1, 'analyze', ?2, ?3, 'queued', ?4)",
        params![id, item_id, import_id, now_ms()],
    )?;
    conn.execute(
        "UPDATE items SET analysis_status = 'pending', analysis_error = NULL WHERE id = ?1",
        [item_id],
    )?;
    Ok(id)
}

// ---- When BPM and key are shown --------------------------------------------------------------
//
// The analyser returns a tempo and a key for almost every file, including one-shots and ambiences
// (a piano note "at 180 BPM", a lake "at 115.6 BPM"). The catalogue only exposes them, and only
// lets the BPM/key filters match them, when the material is musical (a loop, or a sample of at
// least 4 s) and the analyser is confident. Thresholds come from the homelab library (2026-11-26,
// 2 824 analysed items): real rhythmic loops have beatgrid confidence ≥ 0.509, ambience loops
// ≤ 0.332 and no one-shot reaches 0.6 (max 0.546); key confidence is unimodal, so 0.7 keeps the
// top ~30 % (pitched, sustained material) and drops noisy guesses on drums and ambiences.

/// Beatgrid confidence a loop needs for its BPM to be shown (gap between 0.33 and 0.51 in the data).
pub const LOOP_BPM_MIN_CONFIDENCE: f64 = 0.45;
/// Beatgrid confidence a long sample (not tagged as loop) needs for its BPM to be shown.
pub const SAMPLE_BPM_MIN_CONFIDENCE: f64 = 0.6;
/// Key confidence needed for the key to be shown or matched.
pub const KEY_MIN_CONFIDENCE: f64 = 0.7;
/// Shorter samples are one-shots: no tempo nor key.
pub const MIN_MUSICAL_DURATION_MS: i64 = 4000;

fn long_sample(item_type: &str, duration_ms: Option<i64>) -> bool {
    item_type == "sample" && duration_ms.unwrap_or(0) >= MIN_MUSICAL_DURATION_MS
}

/// Whether the detected BPM of an item is reliable enough to show and filter on.
pub fn bpm_visible(item_type: &str, duration_ms: Option<i64>, confidence: Option<f64>) -> bool {
    let confidence = confidence.unwrap_or(0.0);
    (item_type == "loop" && confidence >= LOOP_BPM_MIN_CONFIDENCE)
        || (long_sample(item_type, duration_ms) && confidence >= SAMPLE_BPM_MIN_CONFIDENCE)
}

/// Whether the detected key of an item is reliable enough to show and filter on.
pub fn key_visible(item_type: &str, duration_ms: Option<i64>, confidence: Option<f64>) -> bool {
    (item_type == "loop" || long_sample(item_type, duration_ms))
        && confidence.unwrap_or(0.0) >= KEY_MIN_CONFIDENCE
}

/// SQL expression (alias `i`) equal to the BPM when [`bpm_visible`], else NULL.
pub fn visible_bpm_sql() -> String {
    format!(
        "(CASE WHEN i.bpm IS NOT NULL AND ((i.type = 'loop' AND COALESCE(i.bpm_confidence, 0) >= {LOOP_BPM_MIN_CONFIDENCE})
           OR (i.type = 'sample' AND COALESCE(i.duration_ms, 0) >= {MIN_MUSICAL_DURATION_MS}
               AND COALESCE(i.bpm_confidence, 0) >= {SAMPLE_BPM_MIN_CONFIDENCE})) THEN i.bpm END)"
    )
}

/// SQL condition (alias `i`) true when [`key_visible`].
pub fn key_visible_sql() -> String {
    format!(
        "(COALESCE(i.key_confidence, 0) >= {KEY_MIN_CONFIDENCE}
          AND (i.type = 'loop' OR (i.type = 'sample' AND COALESCE(i.duration_ms, 0) >= {MIN_MUSICAL_DURATION_MS})))"
    )
}

/// Column list matching [`item_json`]. `p` is the joined pack.
pub const ITEM_COLUMNS: &str = "i.id, i.pack_id, i.type, i.name, i.path, i.sha256, i.size, i.container,
    i.analysis_status, i.analysis_error, i.duration_ms, i.sample_rate, i.channels, i.bpm, i.bpm_confidence,
    i.key_tonic, i.key_scale, i.key_camelot, i.key_confidence, i.lufs, i.true_peak_dbtp, i.analyzer,
    i.peaks_sha256, i.warnings, i.created_at, i.updated_at, i.seq,
    p.license, p.attribution, p.share_with_friends,
    (SELECT group_concat(tag, char(31)) FROM item_tags t WHERE t.item_id = i.id)";

/// Builds the public item JSON (sound-library.md §5.2 schema) from a row of [`ITEM_COLUMNS`].
pub fn item_json(r: &Row<'_>) -> rusqlite::Result<Value> {
    let tags: Option<String> = r.get(30)?;
    let mut tags: Vec<String> = tags
        .map(|t| t.split('\u{1f}').map(ToOwned::to_owned).collect())
        .unwrap_or_default();
    tags.sort();
    let warnings: String = r.get(23)?;
    let warnings: Value = serde_json::from_str(&warnings).unwrap_or_else(|_| json!([]));
    let status: String = r.get(8)?;
    let item_type: String = r.get(2)?;
    let duration_ms: Option<i64> = r.get(10)?;
    let bpm_confidence: Option<f64> = r.get(14)?;
    let key_confidence: Option<f64> = r.get(18)?;
    // BPM/key only when musical and confident (see `bpm_visible`); the confidences always go out.
    let show_bpm = bpm_visible(&item_type, duration_ms, bpm_confidence);
    let show_key = key_visible(&item_type, duration_ms, key_confidence);
    let keyed = |idx: usize| -> rusqlite::Result<Option<String>> {
        Ok(if show_key { r.get(idx)? } else { None })
    };
    let analysis = json!({
        "status": status,
        "error": r.get::<_, Option<String>>(9)?,
        "bpm": if show_bpm { r.get::<_, Option<f64>>(13)? } else { None },
        "bpmConfidence": bpm_confidence,
        "key": keyed(15)?,
        "scale": keyed(16)?,
        "camelot": keyed(17)?,
        "keyConfidence": key_confidence,
        "lufs": r.get::<_, Option<f64>>(19)?,
        "truePeakDbtp": r.get::<_, Option<f64>>(20)?,
        "analyzer": r.get::<_, Option<String>>(21)?,
    });
    Ok(json!({
        "id": r.get::<_, String>(0)?,
        "packId": r.get::<_, String>(1)?,
        "type": item_type,
        "name": r.get::<_, String>(3)?,
        "path": r.get::<_, String>(4)?,
        "sha256": r.get::<_, String>(5)?,
        "size": r.get::<_, i64>(6)?,
        "format": {
            "container": r.get::<_, Option<String>>(7)?,
            "sampleRate": r.get::<_, Option<i64>>(11)?,
            "channels": r.get::<_, Option<i64>>(12)?,
            "durationMs": duration_ms,
        },
        "analysis": analysis,
        "tags": tags,
        "license": {
            "id": r.get::<_, String>(27)?,
            "attribution": r.get::<_, Option<String>>(28)?,
            "shareWithFriends": r.get::<_, bool>(29)?,
        },
        "derived": {
            // MVP: the preview endpoint streams the original; Opus previews are P2.
            "previewSha256": r.get::<_, String>(5)?,
            "peaksSha256": r.get::<_, Option<String>>(22)?,
            "instrumentSha256": Value::Null,
        },
        "warnings": warnings,
        "createdAt": iso(r.get(24)?),
        "updatedAt": iso(r.get(25)?),
        "seq": r.get::<_, i64>(26)?,
    }))
}

/// SQL fragment restricting visibility for friend devices.
pub fn visibility_clause(is_owner: bool) -> &'static str {
    if is_owner {
        "1 = 1"
    } else {
        "p.share_with_friends = 1"
    }
}

/// Loads one visible item.
pub fn get_item(conn: &Connection, id: &str, is_owner: bool) -> rusqlite::Result<Option<Value>> {
    let sql = format!(
        "SELECT {ITEM_COLUMNS} FROM items i JOIN packs p ON p.id = i.pack_id
         WHERE i.id = ?1 AND i.deleted = 0 AND {}",
        visibility_clause(is_owner)
    );
    conn.query_row(&sql, [id], item_json).optional()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_should_detect_loops_and_skip_hidden_files() {
        assert_eq!(
            classify("Loops/Keys/a.wav").map(|c| c.item_type),
            Some("loop")
        );
        assert_eq!(
            classify("Drums/kick.WAV").map(|c| c.item_type),
            Some("sample")
        );
        assert_eq!(classify("__MACOSX/Drums/._kick.wav"), None);
        assert_eq!(classify("README.txt"), None);
    }

    #[test]
    fn bpm_and_key_should_only_be_visible_on_confident_musical_items() {
        // Real cases from the homelab library.
        assert!(
            bpm_visible("loop", Some(10_000), Some(0.966)),
            "Copper Step drums"
        );
        assert!(
            bpm_visible("loop", Some(14_800), Some(0.509)),
            "weakest real loop"
        );
        assert!(
            !bpm_visible("loop", Some(45_000), Some(0.0)),
            "lake ambience"
        );
        assert!(
            !bpm_visible("loop", Some(45_000), Some(0.332)),
            "water lapping"
        );
        assert!(
            !bpm_visible("sample", Some(9_200), Some(0.0)),
            "piano note A0"
        );
        assert!(
            !bpm_visible("sample", Some(11_000), Some(0.546)),
            "running shoes"
        );
        assert!(bpm_visible("sample", Some(8_000), Some(0.9)));
        assert!(!bpm_visible("sample", Some(3_900), Some(0.99)), "one-shot");
        assert!(!bpm_visible("ir", Some(8_000), Some(0.99)));
        assert!(!bpm_visible("loop", None, None));

        assert!(key_visible("loop", Some(10_000), Some(0.954)));
        assert!(
            !key_visible("loop", Some(10_000), Some(0.48)),
            "drum loop key guess"
        );
        assert!(
            !key_visible("sample", Some(2_000), Some(0.95)),
            "short one-shot"
        );
        assert!(key_visible("sample", Some(9_200), Some(0.932)));
        assert!(!key_visible("ir", Some(9_200), Some(0.99)));
    }

    #[test]
    fn visibility_sql_should_agree_with_the_rust_rules() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE items (type TEXT, duration_ms INTEGER, bpm REAL, bpm_confidence REAL, key_confidence REAL);",
        )
        .unwrap();
        let types = ["loop", "sample", "ir"];
        let durations = [None, Some(1_000), Some(3_999), Some(4_000), Some(60_000)];
        let confidences = [
            None,
            Some(0.0),
            Some(0.44),
            Some(0.45),
            Some(0.59),
            Some(0.6),
            Some(0.69),
            Some(0.7),
            Some(1.0),
        ];
        let bpm_sql = format!("SELECT {} IS NOT NULL FROM items i", visible_bpm_sql());
        let key_sql = format!("SELECT {} FROM items i", key_visible_sql());
        for t in types {
            for d in durations {
                for c in confidences {
                    conn.execute("DELETE FROM items", []).unwrap();
                    conn.execute(
                        "INSERT INTO items VALUES (?1, ?2, 120.0, ?3, ?3)",
                        rusqlite::params![t, d, c],
                    )
                    .unwrap();
                    let sql_bpm: bool = conn.query_row(&bpm_sql, [], |r| r.get(0)).unwrap();
                    let sql_key: bool = conn.query_row(&key_sql, [], |r| r.get(0)).unwrap();
                    assert_eq!(sql_bpm, bpm_visible(t, d, c), "bpm {t} {d:?} {c:?}");
                    assert_eq!(sql_key, key_visible(t, d, c), "key {t} {d:?} {c:?}");
                }
            }
        }
    }
}
