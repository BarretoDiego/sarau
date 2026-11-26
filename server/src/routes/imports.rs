//! Imports (§5.4) and jobs (§5.5): multipart upload of files or zip packs, import status, stems.

use axum::extract::{Multipart, Path, State};
use axum::http::StatusCode;
use axum::response::Response;
use rusqlite::OptionalExtension;
use serde_json::{json, Value};
use tokio::io::AsyncWriteExt;

use crate::auth::Device;
use crate::catalog::{PackMeta, LICENSES};
use crate::error::{json_response, ApiError, ApiResult};
use crate::ingest::{ingest, ImportRequest, Source};
use crate::state::SharedState;
use crate::util::{extension_of, iso};

struct Upload {
    path: std::path::PathBuf,
    name: String,
    zip: bool,
}

fn basename(name: &str) -> String {
    name.rsplit(['/', '\\'])
        .next()
        .unwrap_or(name)
        .trim()
        .to_string()
}

/// `POST /v1/imports` (multipart/form-data).
///
/// Text fields: `pack` (name), `packId`, `license` (`cc0|cc-by|royalty-free|personal|unknown`),
/// `attribution`, `author`, `shareWithFriends`, `tags` (comma list), `type` (`sample|loop|ir`).
/// File fields: `file` (repeatable): audio/instrument files or `.zip` packs.
pub async fn create_import(
    State(state): State<SharedState>,
    device: Device,
    mut multipart: Multipart,
) -> ApiResult<Response> {
    device.require_owner()?;
    let limit = state.config.max_upload_bytes;
    let mut uploads: Vec<Upload> = Vec::new();
    let mut fields = std::collections::HashMap::<String, String>::new();
    let mut total: u64 = 0;

    let result: ApiResult<()> = async {
        while let Some(mut field) = multipart
            .next_field()
            .await
            .map_err(|e| ApiError::BadRequest("invalid_multipart", e.to_string()))?
        {
            let name = field.name().unwrap_or_default().to_string();
            if let Some(file_name) = field.file_name().map(basename) {
                if file_name.is_empty() || file_name == ".." || file_name == "." {
                    return Err(ApiError::BadRequest(
                        "invalid_filename",
                        "empty file name".into(),
                    ));
                }
                let tmp = state.blobs.temp_path();
                let mut f = tokio::fs::File::create(&tmp).await?;
                uploads.push(Upload {
                    path: tmp,
                    zip: extension_of(&file_name).as_deref() == Some("zip"),
                    name: file_name,
                });
                let mut magic: Vec<u8> = Vec::with_capacity(4);
                while let Some(chunk) = field
                    .chunk()
                    .await
                    .map_err(|e| ApiError::BadRequest("invalid_multipart", e.to_string()))?
                {
                    total += chunk.len() as u64;
                    if total > limit {
                        return Err(ApiError::PayloadTooLarge(format!(
                            "upload exceeds {limit} bytes"
                        )));
                    }
                    if magic.len() < 4 {
                        magic.extend(chunk.iter().take(4 - magic.len()));
                    }
                    f.write_all(&chunk).await?;
                }
                f.sync_all().await?;
                if magic == b"PK\x03\x04" {
                    if let Some(u) = uploads.last_mut() {
                        u.zip = true;
                    }
                }
            } else {
                let text = field
                    .text()
                    .await
                    .map_err(|e| ApiError::BadRequest("invalid_multipart", e.to_string()))?;
                if text.len() > 4096 {
                    return Err(ApiError::BadRequest(
                        "field_too_long",
                        format!("field {name} too long"),
                    ));
                }
                fields.insert(name, text);
            }
        }
        Ok(())
    }
    .await;
    if let Err(e) = result {
        for u in &uploads {
            let _ = tokio::fs::remove_file(&u.path).await;
        }
        return Err(e);
    }
    if uploads.is_empty() {
        return Err(ApiError::BadRequest(
            "no_files",
            "multipart field `file` is required".into(),
        ));
    }

    let license = fields
        .get("license")
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "unknown".to_string());
    if !LICENSES.contains(&license.as_str()) {
        for u in &uploads {
            let _ = tokio::fs::remove_file(&u.path).await;
        }
        return Err(ApiError::BadRequest(
            "invalid_license",
            format!("license must be one of {}", LICENSES.join(", ")),
        ));
    }
    let text = |k: &str| {
        fields
            .get(k)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    };
    let req = ImportRequest {
        user_id: device.user_id.clone(),
        source_kind: "upload",
        pack_id: text("packId"),
        pack: PackMeta {
            name: text("pack").unwrap_or_default(),
            author: text("author"),
            license,
            attribution: text("attribution"),
            share_with_friends: matches!(text("shareWithFriends").as_deref(), Some("1" | "true")),
        },
        tags: text("tags")
            .map(|t| {
                t.split(',')
                    .map(|s| s.trim().to_ascii_lowercase())
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default(),
        type_override: text("type"),
    };
    let sources: Vec<Source> = uploads
        .into_iter()
        .map(|u| {
            if u.zip {
                Source::Zip {
                    path: u.path,
                    owned: true,
                }
            } else {
                Source::File {
                    path: u.path,
                    rel: u.name,
                    owned: true,
                }
            }
        })
        .collect();
    let st = state.clone();
    let report = tokio::task::spawn_blocking(move || ingest(&st, req, sources)).await??;
    if report.jobs > 0 {
        state.jobs_notify.notify_one();
    }
    Ok(json_response(StatusCode::ACCEPTED, &report.to_json()))
}

/// `GET /v1/imports/:id` — extraction/indexing result plus live analysis progress.
pub async fn get_import(
    State(state): State<SharedState>,
    device: Device,
    Path(id): Path<String>,
) -> ApiResult<Response> {
    device.require_owner()?;
    let body = state
        .db
        .call(move |c| {
            let (pack_id, source, total, errors, created, updated): (String, String, i64, String, i64, i64) = c
                .query_row(
                    "SELECT pack_id, source, total_files, errors, created_at, updated_at FROM imports WHERE id = ?1",
                    [&id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
                )
                .optional()?
                .ok_or(ApiError::NotFound("import"))?;
            let mut counts = json!({"queued": 0, "running": 0, "done": 0, "failed": 0, "skipped": 0});
            let mut stmt = c.prepare("SELECT status, COUNT(*) FROM jobs WHERE import_id = ?1 GROUP BY status")?;
            for row in stmt.query_map([&id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))? {
                let (s, n) = row?;
                counts[s] = json!(n);
            }
            let pending = counts["queued"].as_i64().unwrap_or(0) + counts["running"].as_i64().unwrap_or(0);
            let mut stmt = c.prepare(
                "SELECT i.id, i.path, i.type, i.analysis_status, i.analysis_error, i.bpm FROM jobs j
                 JOIN items i ON i.id = j.item_id WHERE j.import_id = ?1 ORDER BY i.path",
            )?;
            let items = stmt
                .query_map([&id], |r| {
                    Ok(json!({
                        "itemId": r.get::<_, String>(0)?,
                        "path": r.get::<_, String>(1)?,
                        "type": r.get::<_, String>(2)?,
                        "analysisStatus": r.get::<_, String>(3)?,
                        "analysisError": r.get::<_, Option<String>>(4)?,
                        "bpm": r.get::<_, Option<f64>>(5)?,
                    }))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            let errors: Value = serde_json::from_str(&errors).unwrap_or_else(|_| json!([]));
            Ok(json!({
                "id": id,
                "packId": pack_id,
                "source": source,
                "status": if pending > 0 { "analyzing" } else { "ready" },
                "totalFiles": total,
                "jobs": counts,
                "items": items,
                "errors": errors,
                "createdAt": iso(created),
                "updatedAt": iso(updated),
            }))
        })
        .await?;
    Ok(json_response(StatusCode::OK, &body))
}

/// `GET /v1/jobs/:id`
pub async fn get_job(
    State(state): State<SharedState>,
    device: Device,
    Path(id): Path<String>,
) -> ApiResult<Response> {
    device.require_owner()?;
    let body = state
        .db
        .call(move |c| {
            c.query_row(
                "SELECT id, kind, item_id, import_id, status, attempts, error, created_at, started_at, finished_at FROM jobs WHERE id = ?1",
                [&id],
                |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?,
                        "kind": r.get::<_, String>(1)?,
                        "itemId": r.get::<_, Option<String>>(2)?,
                        "importId": r.get::<_, Option<String>>(3)?,
                        "status": r.get::<_, String>(4)?,
                        "attempts": r.get::<_, i64>(5)?,
                        "error": r.get::<_, Option<String>>(6)?,
                        "createdAt": iso(r.get(7)?),
                        "startedAt": r.get::<_, Option<i64>>(8)?.map(iso),
                        "finishedAt": r.get::<_, Option<i64>>(9)?.map(iso),
                    }))
                },
            )
            .optional()?
            .ok_or(ApiError::NotFound("job"))
        })
        .await?;
    Ok(json_response(StatusCode::OK, &body))
}

/// `POST /v1/jobs/stems` — not available yet (P2).
pub async fn stems_job(device: Device) -> ApiResult<Response> {
    let _ = device;
    Err(ApiError::NotImplemented(
        "not_implemented",
        "Stem separation is not available in this server version.".into(),
        json!({ "capability": "acervo.stems", "available": false }),
    ))
}

/// `POST /v1/jobs/analyze-vitrola` — server-side Vitrola library scan is P1 (worker hook only).
pub async fn analyze_vitrola_job(device: Device) -> ApiResult<Response> {
    device.require_owner()?;
    Err(ApiError::NotImplemented(
        "not_implemented",
        "Server-side analysis of the Vitrola library is not available yet; clients upload results with PUT /v1/vitrola-analysis/:songId.".into(),
        json!({ "capability": "acervo.vitrola-library-scan", "available": false }),
    ))
}
