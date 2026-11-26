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
    let analysis = json!({
        "status": status,
        "error": r.get::<_, Option<String>>(9)?,
        "bpm": r.get::<_, Option<f64>>(13)?,
        "bpmConfidence": r.get::<_, Option<f64>>(14)?,
        "key": r.get::<_, Option<String>>(15)?,
        "scale": r.get::<_, Option<String>>(16)?,
        "camelot": r.get::<_, Option<String>>(17)?,
        "keyConfidence": r.get::<_, Option<f64>>(18)?,
        "lufs": r.get::<_, Option<f64>>(19)?,
        "truePeakDbtp": r.get::<_, Option<f64>>(20)?,
        "analyzer": r.get::<_, Option<String>>(21)?,
    });
    Ok(json!({
        "id": r.get::<_, String>(0)?,
        "packId": r.get::<_, String>(1)?,
        "type": r.get::<_, String>(2)?,
        "name": r.get::<_, String>(3)?,
        "path": r.get::<_, String>(4)?,
        "sha256": r.get::<_, String>(5)?,
        "size": r.get::<_, i64>(6)?,
        "format": {
            "container": r.get::<_, Option<String>>(7)?,
            "sampleRate": r.get::<_, Option<i64>>(11)?,
            "channels": r.get::<_, Option<i64>>(12)?,
            "durationMs": r.get::<_, Option<i64>>(10)?,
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
}
