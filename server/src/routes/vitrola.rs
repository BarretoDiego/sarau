//! Vitrola analysis cache (§5.7): clients upload results for a Vitrola song id + audio content
//! hash; other devices fetch them in batch so a song is analysed once per analyzer version.

use std::collections::HashMap;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::Response;
use axum::Json;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::auth::Device;
use crate::db::next_seq;
use crate::error::{json_response, ApiError, ApiResult};
use crate::state::SharedState;
use crate::util::{is_sha256_hex, iso, now_ms};

const MAX_BATCH: usize = 1000;

fn valid_song_id(id: &str) -> ApiResult<()> {
    if !id.is_empty() && id.len() <= 128 && id.chars().all(|c| !c.is_control()) {
        Ok(())
    } else {
        Err(ApiError::BadRequest(
            "invalid_song_id",
            "songId must be 1..128 printable chars".into(),
        ))
    }
}

fn entry_json(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let body: String = r.get(3)?;
    Ok(json!({
        "songId": r.get::<_, String>(0)?,
        "fileSha256": r.get::<_, String>(1)?,
        "analyzerVersion": r.get::<_, String>(2)?,
        "analysis": serde_json::from_str::<Value>(&body).unwrap_or(Value::Null),
        "deviceId": r.get::<_, String>(4)?,
        "updatedAt": iso(r.get(5)?),
        "seq": r.get::<_, i64>(6)?,
    }))
}

const COLS: &str = "song_id, file_sha256, analyzer_version, body, device_id, updated_at, seq";

fn lookup(
    c: &Connection,
    song: &str,
    sha: Option<&str>,
    analyzer: Option<&str>,
) -> rusqlite::Result<Option<Value>> {
    c.query_row(
        &format!(
            "SELECT {COLS} FROM vitrola_analysis WHERE song_id = ?1
             AND (?2 IS NULL OR file_sha256 = ?2) AND (?3 IS NULL OR analyzer_version = ?3)
             ORDER BY updated_at DESC LIMIT 1"
        ),
        params![song, sha, analyzer],
        entry_json,
    )
    .optional()
}

/// Body of `PUT /v1/vitrola-analysis/:songId`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PutAnalysis {
    file_sha256: String,
    analyzer_version: String,
    analysis: Value,
}

/// `PUT /v1/vitrola-analysis/:songId`
pub async fn put_analysis(
    State(state): State<SharedState>,
    device: Device,
    Path(song): Path<String>,
    Json(body): Json<PutAnalysis>,
) -> ApiResult<Response> {
    device.require_write()?;
    valid_song_id(&song)?;
    let sha = body.file_sha256.trim().to_ascii_lowercase();
    if !is_sha256_hex(&sha) {
        return Err(ApiError::BadRequest(
            "invalid_sha256",
            "fileSha256 must be 64 hex chars".into(),
        ));
    }
    let analyzer = body.analyzer_version.trim().to_string();
    if analyzer.is_empty() || analyzer.len() > 64 {
        return Err(ApiError::BadRequest(
            "invalid_analyzer",
            "analyzerVersion must be 1..64 chars".into(),
        ));
    }
    if !body.analysis.is_object() {
        return Err(ApiError::BadRequest(
            "invalid_analysis",
            "analysis must be a JSON object".into(),
        ));
    }
    let entry = state
        .db
        .call(move |c| {
            let tx = c.transaction()?;
            let created = lookup(&tx, &song, Some(&sha), Some(&analyzer))?.is_none();
            let seq = next_seq(&tx)?;
            tx.execute(
                "INSERT INTO vitrola_analysis (song_id, file_sha256, analyzer_version, body, device_id, updated_at, seq)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT (song_id, file_sha256, analyzer_version) DO UPDATE SET
                   body = excluded.body, device_id = excluded.device_id,
                   updated_at = excluded.updated_at, seq = excluded.seq",
                params![song, sha, analyzer, body.analysis.to_string(), device.id, now_ms(), seq],
            )?;
            let mut v = lookup(&tx, &song, Some(&sha), Some(&analyzer))?.ok_or(ApiError::NotFound("analysis"))?;
            tx.commit()?;
            v["created"] = json!(created);
            Ok(v)
        })
        .await?;
    let status = if entry["created"].as_bool().unwrap_or(false) {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok(json_response(status, &entry))
}

/// `GET /v1/vitrola-analysis/:songId?fileSha256=&analyzerVersion=`
pub async fn get_analysis(
    State(state): State<SharedState>,
    _device: Device,
    Path(song): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> ApiResult<Response> {
    valid_song_id(&song)?;
    let entry = state
        .db
        .call(move |c| {
            lookup(
                c,
                &song,
                q.get("fileSha256")
                    .map(|s| s.to_ascii_lowercase())
                    .as_deref(),
                q.get("analyzerVersion").map(String::as_str),
            )?
            .ok_or(ApiError::NotFound("analysis"))
        })
        .await?;
    Ok(json_response(StatusCode::OK, &entry))
}

/// Body of `POST /v1/vitrola-analysis/batch`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchQuery {
    ids: Vec<String>,
    /// Optional expected hash per song id (stale entries are reported as missing).
    #[serde(default)]
    file_sha256: HashMap<String, String>,
    analyzer_version: Option<String>,
}

/// `POST /v1/vitrola-analysis/batch` — `{ids, fileSha256?: {id: sha}, analyzerVersion?}`.
pub async fn batch_analysis(
    State(state): State<SharedState>,
    _device: Device,
    Json(q): Json<BatchQuery>,
) -> ApiResult<Response> {
    if q.ids.len() > MAX_BATCH {
        return Err(ApiError::BadRequest(
            "batch_too_large",
            format!("max {MAX_BATCH} ids per batch"),
        ));
    }
    let body = state
        .db
        .call(move |c| {
            let mut results = serde_json::Map::new();
            let mut missing = Vec::new();
            for id in &q.ids {
                let sha = q.file_sha256.get(id).map(|s| s.to_ascii_lowercase());
                match lookup(c, id, sha.as_deref(), q.analyzer_version.as_deref())? {
                    Some(v) => {
                        results.insert(id.clone(), v);
                    }
                    None => missing.push(id.clone()),
                }
            }
            Ok(json!({ "results": results, "missing": missing }))
        })
        .await?;
    Ok(json_response(StatusCode::OK, &body))
}

/// `GET /v1/vitrola-analysis?since=<cursor>&limit=` — incremental sync for offline DJ use.
pub async fn sync_analysis(
    State(state): State<SharedState>,
    _device: Device,
    Query(q): Query<HashMap<String, String>>,
) -> ApiResult<Response> {
    let since: i64 = q.get("since").and_then(|s| s.parse().ok()).unwrap_or(0);
    let limit: i64 = q
        .get("limit")
        .and_then(|s| s.parse().ok())
        .unwrap_or(500)
        .clamp(1, 2000);
    let body = state
        .db
        .call(move |c| {
            let mut stmt = c.prepare(&format!(
                "SELECT {COLS} FROM vitrola_analysis WHERE seq > ?1 ORDER BY seq LIMIT ?2"
            ))?;
            let mut rows: Vec<Value> = stmt
                .query_map(params![since, limit + 1], entry_json)?
                .collect::<Result<_, _>>()?;
            let more = rows.len() as i64 > limit;
            rows.truncate(usize::try_from(limit).unwrap_or(0));
            let cursor = rows.last().and_then(|r| r["seq"].as_i64()).unwrap_or(since);
            Ok(json!({ "entries": rows, "cursor": cursor.to_string(), "hasMore": more }))
        })
        .await?;
    Ok(json_response(StatusCode::OK, &body))
}
