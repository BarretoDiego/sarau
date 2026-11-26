//! Import pipeline (sound-library.md §5.4): uploaded files, zip packs and inbox folders become
//! content-addressed blobs + catalog items; audio gets an analysis job. Runs on blocking threads.
//!
//! Zip safety: every entry name is validated **before** anything is written. Absolute paths,
//! `..` components, backslash tricks and symlink entries reject the whole archive
//! (`unsafe_archive_path`). Extraction is bounded by entry count and by actual (not declared)
//! uncompressed bytes, so zip bombs stop at the budget.

use std::fs::{self, File};
use std::io;
use std::path::{Component, Path, PathBuf};

use rusqlite::params;
use serde_json::{json, Value};

use crate::catalog::{classify, ensure_pack, upsert_item, NewItem, PackMeta};
use crate::error::ApiError;
use crate::state::AppState;
use crate::util::{new_id, now_ms, stem_of};

/// One input of an import.
#[derive(Debug, Clone)]
pub enum Source {
    /// A zip archive (pack). `owned` temp files are deleted after processing.
    Zip {
        /// Archive path.
        path: PathBuf,
        /// Delete when done.
        owned: bool,
    },
    /// A single file with its relative path inside the pack.
    File {
        /// File path.
        path: PathBuf,
        /// Relative path recorded on the item.
        rel: String,
        /// The file is an upload temp inside the store's temp dir (renamed, not copied).
        owned: bool,
    },
    /// A directory tree (inbox import); symlinks are ignored.
    Dir {
        /// Root directory.
        path: PathBuf,
    },
}

/// Import parameters.
#[derive(Debug, Clone)]
pub struct ImportRequest {
    /// Requesting user.
    pub user_id: String,
    /// `upload` or `inbox`.
    pub source_kind: &'static str,
    /// Existing pack to add to.
    pub pack_id: Option<String>,
    /// Pack metadata (name may be empty → derived from the first archive or `Uploads`).
    pub pack: PackMeta,
    /// Extra tags for every item.
    pub tags: Vec<String>,
    /// Forces the item type of audio files (`sample`/`loop`/`ir`).
    pub type_override: Option<String>,
}

/// Outcome of an import.
#[derive(Debug, Clone)]
pub struct ImportReport {
    /// Import id.
    pub import_id: String,
    /// Pack id.
    pub pack_id: String,
    /// Catalogued items `(item_id, path)`.
    pub items: Vec<(String, String)>,
    /// Number of analysis jobs queued.
    pub jobs: usize,
    /// Per-file problems `(path, message)`.
    pub errors: Vec<(String, String)>,
}

impl ImportReport {
    /// JSON body for the `202 Accepted` response.
    pub fn to_json(&self) -> Value {
        json!({
            "importId": self.import_id,
            "packId": self.pack_id,
            "status": if self.jobs > 0 { "analyzing" } else { "ready" },
            "items": self.items.iter().map(|(id, path)| json!({"itemId": id, "path": path})).collect::<Vec<_>>(),
            "jobs": self.jobs,
            "errors": errors_json(&self.errors),
        })
    }
}

fn errors_json(errors: &[(String, String)]) -> Value {
    Value::Array(
        errors
            .iter()
            .map(|(p, m)| json!({"path": p, "error": m}))
            .collect(),
    )
}

fn bad(code: &'static str, msg: impl Into<String>) -> ApiError {
    ApiError::BadRequest(code, msg.into())
}

/// Validates a zip entry name, returning the safe relative path.
pub fn safe_entry_path(name: &str) -> Option<String> {
    if name.is_empty() || name.contains('\\') || name.contains('\0') || name.starts_with('/') {
        return None;
    }
    let mut parts = Vec::new();
    for comp in Path::new(name).components() {
        match comp {
            Component::Normal(p) => parts.push(p.to_str()?.to_string()),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => return None,
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

struct Budget {
    remaining: u64,
}

struct Stored {
    rel: String,
    sha: String,
    size: u64,
}

fn validate_zip(path: &Path, max_entries: usize, budget: u64) -> Result<(), ApiError> {
    let mut archive = zip::ZipArchive::new(File::open(path)?)
        .map_err(|e| bad("invalid_archive", format!("not a valid zip archive: {e}")))?;
    if archive.len() > max_entries {
        return Err(bad(
            "too_many_entries",
            format!("archive has {} entries (max {max_entries})", archive.len()),
        ));
    }
    let mut declared: u64 = 0;
    for i in 0..archive.len() {
        let entry = archive
            .by_index_raw(i)
            .map_err(|e| bad("invalid_archive", e.to_string()))?;
        let name = entry.name().to_string();
        let is_symlink = entry
            .unix_mode()
            .is_some_and(|m| m & 0o170_000 == 0o120_000);
        if safe_entry_path(&name).is_none() || entry.enclosed_name().is_none() || is_symlink {
            return Err(bad(
                "unsafe_archive_path",
                format!("archive entry {name:?} escapes the pack directory or is a symlink; archive rejected"),
            ));
        }
        declared = declared.saturating_add(entry.size());
    }
    if declared > budget {
        return Err(ApiError::PayloadTooLarge(format!(
            "archive expands to {declared} bytes (max {budget})"
        )));
    }
    Ok(())
}

fn extract_zip(
    state: &AppState,
    path: &Path,
    budget: &mut Budget,
    out: &mut Vec<Stored>,
    errors: &mut Vec<(String, String)>,
) -> Result<(), ApiError> {
    let mut archive = zip::ZipArchive::new(File::open(path)?)
        .map_err(|e| bad("invalid_archive", e.to_string()))?;
    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| bad("invalid_archive", e.to_string()))?;
        if entry.is_dir() {
            continue;
        }
        let Some(rel) = safe_entry_path(entry.name()) else {
            return Err(bad("unsafe_archive_path", "unsafe archive entry"));
        };
        if classify(&rel).is_none() {
            continue;
        }
        match state.blobs.put_reader(&mut entry, budget.remaining) {
            Ok((sha, size)) => {
                budget.remaining = budget.remaining.saturating_sub(size);
                out.push(Stored { rel, sha, size });
            }
            Err(e) if e.kind() == io::ErrorKind::InvalidData => {
                return Err(ApiError::PayloadTooLarge(format!(
                    "archive exceeds the extraction budget at {rel:?}"
                )));
            }
            Err(e) => errors.push((rel, format!("extract failed: {e}"))),
        }
    }
    Ok(())
}

fn walk_dir(root: &Path, dir: &Path, acc: &mut Vec<(PathBuf, String)>) -> io::Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let meta = fs::symlink_metadata(entry.path())?;
        if meta.file_type().is_symlink() {
            continue;
        }
        let p = entry.path();
        if meta.is_dir() {
            walk_dir(root, &p, acc)?;
        } else if meta.is_file() {
            if let Some(rel) = p
                .strip_prefix(root)
                .ok()
                .and_then(|r| r.to_str())
                .and_then(|r| safe_entry_path(&r.replace(std::path::MAIN_SEPARATOR, "/")))
            {
                acc.push((p.clone(), rel));
            }
        }
    }
    Ok(())
}

/// Runs an import synchronously. Call from a blocking thread.
pub fn ingest(
    state: &AppState,
    mut req: ImportRequest,
    sources: Vec<Source>,
) -> Result<ImportReport, ApiError> {
    let cfg = &state.config;
    let result = (|| {
        // 1. Validate every archive before touching the store or the database.
        for s in &sources {
            if let Source::Zip { path, .. } = s {
                validate_zip(path, cfg.max_zip_entries, cfg.max_extract_bytes)?;
            }
        }
        if req.pack.name.trim().is_empty() {
            req.pack.name = sources
                .iter()
                .find_map(|s| match s {
                    Source::Zip { path, .. } | Source::Dir { path } => {
                        path.file_name().and_then(|n| n.to_str()).map(stem_of)
                    }
                    Source::File { .. } => None,
                })
                .unwrap_or_else(|| "Uploads".to_string());
        }

        // 2. Store blobs.
        let mut budget = Budget {
            remaining: cfg.max_extract_bytes,
        };
        let mut stored = Vec::new();
        let mut errors = Vec::new();
        for s in &sources {
            match s {
                Source::Zip { path, .. } => {
                    extract_zip(state, path, &mut budget, &mut stored, &mut errors)?;
                }
                Source::File { path, rel, owned } => {
                    if classify(rel).is_none() {
                        errors.push((rel.clone(), "unsupported file type".to_string()));
                        continue;
                    }
                    let res = if *owned {
                        state.blobs.put_owned_temp(path)
                    } else {
                        File::open(path).and_then(|f| state.blobs.put_reader(f, budget.remaining))
                    };
                    match res {
                        Ok((sha, size)) => {
                            budget.remaining = budget.remaining.saturating_sub(size);
                            stored.push(Stored {
                                rel: rel.clone(),
                                sha,
                                size,
                            });
                        }
                        Err(e) => errors.push((rel.clone(), format!("store failed: {e}"))),
                    }
                }
                Source::Dir { path } => {
                    let mut files = Vec::new();
                    walk_dir(path, path, &mut files)?;
                    for (p, rel) in files {
                        if classify(&rel).is_none() {
                            continue;
                        }
                        match File::open(&p)
                            .and_then(|f| state.blobs.put_reader(f, budget.remaining))
                        {
                            Ok((sha, size)) => {
                                budget.remaining = budget.remaining.saturating_sub(size);
                                stored.push(Stored { rel, sha, size });
                            }
                            Err(e) => errors.push((rel, format!("store failed: {e}"))),
                        }
                    }
                }
            }
        }

        // 3. Catalogue in one transaction.
        state.db.blocking(|conn| {
            let tx = conn.transaction()?;
            let pack_id = match &req.pack_id {
                Some(id) => {
                    let exists: bool = tx.query_row(
                        "SELECT EXISTS(SELECT 1 FROM packs WHERE id = ?1)",
                        [id],
                        |r| r.get(0),
                    )?;
                    if !exists {
                        return Err(ApiError::NotFound("pack"));
                    }
                    id.clone()
                }
                None => ensure_pack(&tx, &req.pack, &req.user_id)?,
            };
            let import_id = new_id("imp");
            let now = now_ms();
            tx.execute(
                "INSERT INTO imports (id, user_id, pack_id, source, status, total_files, errors, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, 'indexed', ?5, ?6, ?7, ?7)",
                params![
                    import_id,
                    req.user_id,
                    pack_id,
                    req.source_kind,
                    i64::try_from(stored.len()).unwrap_or(i64::MAX),
                    errors_json(&errors).to_string(),
                    now
                ],
            )?;
            let mut items = Vec::new();
            let mut jobs = 0;
            for s in &stored {
                let Some(mut class) = classify(&s.rel) else {
                    continue;
                };
                if let (true, Some(t)) = (class.audio, req.type_override.as_deref()) {
                    class.item_type = match t {
                        "loop" => "loop",
                        "ir" => "ir",
                        _ => "sample",
                    };
                }
                let (item_id, job) = upsert_item(
                    &tx,
                    &pack_id,
                    &NewItem {
                        path: s.rel.clone(),
                        sha256: s.sha.clone(),
                        size: s.size,
                        class,
                        tags: req.tags.clone(),
                    },
                    Some(&import_id),
                )?;
                if job.is_some() {
                    jobs += 1;
                }
                items.push((item_id, s.rel.clone()));
            }
            tx.commit()?;
            Ok(ImportReport {
                import_id,
                pack_id,
                items,
                jobs,
                errors: errors.clone(),
            })
        })
    })();

    for s in &sources {
        match s {
            Source::Zip { path, owned: true }
            | Source::File {
                path, owned: true, ..
            } => {
                let _ = fs::remove_file(path);
            }
            _ => {}
        }
    }
    result
}

/// Imports everything in `<data>/inbox` (zips → one pack each, folders → one pack each, loose
/// files → pack `Inbox`) and moves processed entries to `inbox/_imported/<timestamp>/`.
pub fn ingest_inbox(state: &AppState, base: ImportRequest) -> Result<Vec<Value>, ApiError> {
    let inbox = state.inbox_dir();
    let done_dir = inbox.join("_imported").join(now_ms().to_string());
    let mut reports = Vec::new();
    let mut loose = Vec::new();
    for entry in fs::read_dir(&inbox)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') || name.starts_with('_') {
            continue;
        }
        let meta = fs::symlink_metadata(entry.path())?;
        let path = entry.path();
        let source = if meta.is_dir() {
            Some(Source::Dir { path: path.clone() })
        } else if meta.is_file() && name.to_ascii_lowercase().ends_with(".zip") {
            Some(Source::Zip {
                path: path.clone(),
                owned: false,
            })
        } else if meta.is_file() {
            loose.push((path.clone(), name.clone()));
            None
        } else {
            None
        };
        if let Some(src) = source {
            let mut req = base.clone();
            req.pack.name = stem_of(&name);
            let res = ingest(state, req, vec![src]);
            reports.push(match res {
                Ok(r) => {
                    fs::create_dir_all(&done_dir)?;
                    fs::rename(&path, done_dir.join(&name))?;
                    json!({"entry": name, "import": r.to_json()})
                }
                Err(e) => json!({"entry": name, "error": e.to_string()}),
            });
        }
    }
    if !loose.is_empty() {
        let mut req = base;
        req.pack.name = "Inbox".to_string();
        let sources = loose
            .iter()
            .map(|(p, n)| Source::File {
                path: p.clone(),
                rel: n.clone(),
                owned: false,
            })
            .collect();
        let r = ingest(state, req, sources)?;
        fs::create_dir_all(&done_dir)?;
        for (p, n) in &loose {
            fs::rename(p, done_dir.join(n))?;
        }
        reports.push(json!({"entry": "(loose files)", "import": r.to_json()}));
    }
    Ok(reports)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_entry_path_should_reject_traversal() {
        assert_eq!(safe_entry_path("../evil.wav"), None);
        assert_eq!(safe_entry_path("a/../../evil.wav"), None);
        assert_eq!(safe_entry_path("/etc/passwd"), None);
        assert_eq!(safe_entry_path("a\\..\\b.wav"), None);
        assert_eq!(
            safe_entry_path("./Kits/kick.wav").as_deref(),
            Some("Kits/kick.wav")
        );
    }
}
