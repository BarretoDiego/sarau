//! Catalog API (sound-library.md §5.2): packs, items search, detail, preview, peaks, blobs, tags,
//! changes feed.

use std::collections::HashMap;

use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::TryStreamExt;
use rusqlite::types::Value as SqlValue;
use rusqlite::{params_from_iter, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

use crate::analysis::normalize_tonic;
use crate::auth::Device;
use crate::catalog::{
    enqueue_analysis, get_item, item_json, key_visible_sql, visibility_clause, visible_bpm_sql,
    ITEM_COLUMNS, ITEM_TYPES,
};
use crate::error::{json_response, ApiError, ApiResult};
use crate::http::files::{content_type_for, serve_file, ServeOptions};
use crate::search::parse_query;
use crate::state::SharedState;
use crate::util::{extension_of, is_sha256_hex};

const DEFAULT_LIMIT: i64 = 50;
const MAX_LIMIT: i64 = 500;

fn page(limit: Option<i64>, cursor: Option<&str>) -> (i64, i64) {
    let limit = limit.unwrap_or(DEFAULT_LIMIT).clamp(1, MAX_LIMIT);
    let offset = cursor
        .and_then(|c| c.parse::<i64>().ok())
        .unwrap_or(0)
        .max(0);
    (limit, offset)
}

fn like(s: &str) -> String {
    let escaped = s
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_");
    format!("%{escaped}%")
}

/// Query of `GET /v1/packs`.
#[derive(Debug, Deserialize)]
pub struct PacksQuery {
    q: Option<String>,
    license: Option<String>,
    limit: Option<i64>,
    cursor: Option<String>,
}

fn pack_json(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": r.get::<_, String>(0)?,
        "slug": r.get::<_, String>(1)?,
        "name": r.get::<_, String>(2)?,
        "author": r.get::<_, Option<String>>(3)?,
        "license": {
            "id": r.get::<_, String>(4)?,
            "attribution": r.get::<_, Option<String>>(5)?,
            "shareWithFriends": r.get::<_, bool>(6)?,
        },
        "itemCount": r.get::<_, i64>(7)?,
        "size": r.get::<_, i64>(8)?,
        "createdAt": crate::util::iso(r.get(9)?),
        "updatedAt": crate::util::iso(r.get(10)?),
    }))
}

const PACK_COLUMNS: &str =
    "p.id, p.slug, p.name, p.author, p.license, p.attribution, p.share_with_friends,
    (SELECT COUNT(*) FROM items i WHERE i.pack_id = p.id AND i.deleted = 0),
    (SELECT COALESCE(SUM(size), 0) FROM items i WHERE i.pack_id = p.id AND i.deleted = 0),
    p.created_at, p.updated_at";

fn type_counts(conn: &rusqlite::Connection, pack_id: &str) -> rusqlite::Result<Value> {
    let mut stmt = conn.prepare(
        "SELECT type, COUNT(*) FROM items WHERE pack_id = ?1 AND deleted = 0 GROUP BY type",
    )?;
    let mut map = serde_json::Map::new();
    for row in stmt.query_map([pack_id], |r| {
        Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
    })? {
        let (t, n) = row?;
        map.insert(t, json!(n));
    }
    Ok(Value::Object(map))
}

/// `GET /v1/packs`
pub async fn list_packs(
    State(state): State<SharedState>,
    device: Device,
    Query(q): Query<PacksQuery>,
) -> ApiResult<Response> {
    let owner = device.is_owner();
    let (limit, offset) = page(q.limit, q.cursor.as_deref());
    let body = state
        .db
        .call(move |c| {
            let mut sql = format!(
                "SELECT {PACK_COLUMNS} FROM packs p WHERE {}",
                visibility_clause(owner)
            );
            let mut args: Vec<SqlValue> = Vec::new();
            if let Some(text) = q.q.as_deref().filter(|s| !s.trim().is_empty()) {
                sql.push_str(" AND (p.name LIKE ? ESCAPE '\\' OR p.author LIKE ? ESCAPE '\\')");
                args.push(SqlValue::Text(like(text.trim())));
                args.push(SqlValue::Text(like(text.trim())));
            }
            if let Some(l) = q.license.as_deref().filter(|s| !s.is_empty()) {
                sql.push_str(" AND p.license = ?");
                args.push(SqlValue::Text(l.to_string()));
            }
            sql.push_str(" ORDER BY p.name COLLATE NOCASE LIMIT ? OFFSET ?");
            args.push(SqlValue::Integer(limit + 1));
            args.push(SqlValue::Integer(offset));
            let mut stmt = c.prepare(&sql)?;
            let mut packs: Vec<Value> = stmt
                .query_map(params_from_iter(args), pack_json)?
                .collect::<Result<_, _>>()?;
            let more = packs.len() as i64 > limit;
            packs.truncate(usize::try_from(limit).unwrap_or(0));
            for p in &mut packs {
                let id = p["id"].as_str().unwrap_or_default().to_string();
                p["countsByType"] = type_counts(c, &id)?;
            }
            Ok(json!({
                "packs": packs,
                "nextCursor": if more { Some((offset + limit).to_string()) } else { None },
            }))
        })
        .await?;
    Ok(json_response(StatusCode::OK, &body))
}

async fn load_pack(state: &SharedState, id: String, owner: bool) -> ApiResult<Value> {
    state
        .db
        .call(move |c| {
            let sql = format!(
                "SELECT {PACK_COLUMNS} FROM packs p WHERE p.id = ?1 AND {}",
                visibility_clause(owner)
            );
            let mut pack = c
                .query_row(&sql, [&id], pack_json)
                .optional()?
                .ok_or(ApiError::NotFound("pack"))?;
            pack["countsByType"] = type_counts(c, &id)?;
            Ok(pack)
        })
        .await
}

/// `GET /v1/packs/:packId`
pub async fn get_pack(
    State(state): State<SharedState>,
    device: Device,
    Path(id): Path<String>,
) -> ApiResult<Response> {
    let pack = load_pack(&state, id, device.is_owner()).await?;
    Ok(json_response(StatusCode::OK, &pack))
}

/// `GET /v1/packs/:packId/manifest`
pub async fn pack_manifest(
    State(state): State<SharedState>,
    device: Device,
    Path(id): Path<String>,
) -> ApiResult<Response> {
    let pack = load_pack(&state, id.clone(), device.is_owner()).await?;
    let items = state
        .db
        .call(move |c| {
            let mut stmt = c.prepare(
                "SELECT id, path, sha256, size, type FROM items WHERE pack_id = ?1 AND deleted = 0 ORDER BY path",
            )?;
            let rows = stmt
                .query_map([&id], |r| {
                    Ok(json!({
                        "itemId": r.get::<_, String>(0)?,
                        "path": r.get::<_, String>(1)?,
                        "sha256": r.get::<_, String>(2)?,
                        "size": r.get::<_, i64>(3)?,
                        "type": r.get::<_, String>(4)?,
                    }))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .await?;
    Ok(json_response(
        StatusCode::OK,
        &json!({ "pack": pack, "items": items }),
    ))
}

/// Query of `GET /v1/items` (all optional).
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemsQuery {
    q: Option<String>,
    #[serde(rename = "type")]
    item_type: Option<String>,
    tags: Option<String>,
    tag: Option<String>,
    bpm_min: Option<f64>,
    bpm_max: Option<f64>,
    bpm_half_double: Option<String>,
    key: Option<String>,
    scale: Option<String>,
    /// Max duration in seconds.
    dur_max: Option<f64>,
    pack: Option<String>,
    fav: Option<String>,
    analysis: Option<String>,
    sort: Option<String>,
    limit: Option<i64>,
    cursor: Option<String>,
}

fn truthy(s: Option<&str>) -> bool {
    matches!(s, Some("1" | "true" | "yes"))
}

/// A `WHERE` fragment and its bound values.
type Condition = (String, Vec<SqlValue>);

fn number_range_condition(expr: &str, lo: f64, hi: f64, half_double: bool) -> Condition {
    if half_double {
        (
            format!(" AND ({expr} BETWEEN ? AND ? OR {expr} * 2 BETWEEN ? AND ? OR {expr} / 2 BETWEEN ? AND ?)"),
            (0..3)
                .flat_map(|_| [SqlValue::Real(lo), SqlValue::Real(hi)])
                .collect(),
        )
    } else {
        (
            format!(" AND {expr} BETWEEN ? AND ?"),
            vec![SqlValue::Real(lo), SqlValue::Real(hi)],
        )
    }
}

/// `GET /v1/items` — faceted search.
///
/// `q` understands tempo (`loop 120`, `120 bpm`, `90-100`, see [`crate::search`]); BPM and key
/// filters only match confident values ([`crate::catalog::bpm_visible`]). The first page also
/// carries `countsByType` (same search and filters, ignoring `type`) and, when `q` mentioned a
/// tempo, `query` with the words and BPM window that were applied.
pub async fn search_items(
    State(state): State<SharedState>,
    device: Device,
    Query(q): Query<ItemsQuery>,
) -> ApiResult<Response> {
    let owner = device.is_owner();
    let user = device.user_id.clone();
    let (limit, offset) = page(q.limit, q.cursor.as_deref());
    let bpm_expr = visible_bpm_sql();
    let key_cond = key_visible_sql();
    let mut conds: Vec<Condition> = Vec::new();

    let parsed = parse_query(q.q.as_deref().unwrap_or_default(), 8);
    for word in &parsed.words {
        conds.push((
            " AND (i.name LIKE ? ESCAPE '\\' OR i.path LIKE ? ESCAPE '\\')".into(),
            vec![SqlValue::Text(like(word)), SqlValue::Text(like(word))],
        ));
    }
    for (text, (lo, hi)) in &parsed.loose {
        conds.push((
            format!(" AND (i.name LIKE ? ESCAPE '\\' OR i.path LIKE ? ESCAPE '\\' OR {bpm_expr} BETWEEN ? AND ?)"),
            vec![
                SqlValue::Text(like(text)),
                SqlValue::Text(like(text)),
                SqlValue::Real(*lo),
                SqlValue::Real(*hi),
            ],
        ));
    }
    if let Some((lo, hi)) = parsed.bpm {
        conds.push(number_range_condition(&bpm_expr, lo, hi, false));
    }
    let mut type_cond: Option<Condition> = None;
    if let Some(types) = q.item_type.as_deref().filter(|s| !s.is_empty()) {
        let types: Vec<&str> = types
            .split(',')
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .collect();
        if let Some(bad) = types.iter().find(|t| !ITEM_TYPES.contains(t)) {
            return Err(ApiError::BadRequest(
                "invalid_type",
                format!("unknown item type {bad:?}"),
            ));
        }
        type_cond = Some((
            format!(" AND i.type IN ({})", vec!["?"; types.len()].join(",")),
            types
                .into_iter()
                .map(|t| SqlValue::Text(t.to_string()))
                .collect(),
        ));
    }
    let tag_list = [q.tags.as_deref(), q.tag.as_deref()]
        .into_iter()
        .flatten()
        .flat_map(|s| s.split(','))
        .map(|t| t.trim().to_ascii_lowercase())
        .filter(|t| !t.is_empty())
        .collect::<Vec<_>>();
    for tag in tag_list {
        let prefix = format!("{}/%", tag.replace('%', "\\%").replace('_', "\\_"));
        conds.push((
            " AND EXISTS (SELECT 1 FROM item_tags t WHERE t.item_id = i.id AND (t.tag = ? OR t.tag LIKE ? ESCAPE '\\'))".into(),
            vec![SqlValue::Text(tag), SqlValue::Text(prefix)],
        ));
    }
    if q.bpm_min.is_some() || q.bpm_max.is_some() {
        conds.push(number_range_condition(
            &bpm_expr,
            q.bpm_min.unwrap_or(0.0),
            q.bpm_max.unwrap_or(10_000.0),
            truthy(q.bpm_half_double.as_deref()),
        ));
    }
    if let Some(key) = q.key.as_deref().filter(|s| !s.is_empty()) {
        let tonic = normalize_tonic(key)
            .ok_or_else(|| ApiError::BadRequest("invalid_key", format!("unknown key {key:?}")))?;
        conds.push((
            format!(" AND i.key_tonic = ? AND {key_cond}"),
            vec![SqlValue::Text(tonic)],
        ));
    }
    if let Some(scale) = q.scale.as_deref().filter(|s| !s.is_empty()) {
        if scale != "major" && scale != "minor" {
            return Err(ApiError::BadRequest(
                "invalid_scale",
                "scale must be major or minor".into(),
            ));
        }
        conds.push((
            format!(" AND i.key_scale = ? AND {key_cond}"),
            vec![SqlValue::Text(scale.to_string())],
        ));
    }
    if let Some(d) = q.dur_max {
        conds.push((
            " AND i.duration_ms <= ?".into(),
            vec![SqlValue::Real(d * 1000.0)],
        ));
    }
    if let Some(p) = q.pack.as_deref().filter(|s| !s.is_empty()) {
        conds.push((
            " AND i.pack_id = ?".into(),
            vec![SqlValue::Text(p.to_string())],
        ));
    }
    if let Some(a) = q.analysis.as_deref().filter(|s| !s.is_empty()) {
        conds.push((
            " AND i.analysis_status = ?".into(),
            vec![SqlValue::Text(a.to_string())],
        ));
    }
    if truthy(q.fav.as_deref()) {
        conds.push((
            " AND EXISTS (SELECT 1 FROM favorites f WHERE f.item_id = i.id AND f.user_id = ?)"
                .into(),
            vec![SqlValue::Text(user)],
        ));
    }

    let from = format!(
        "FROM items i JOIN packs p ON p.id = i.pack_id WHERE i.deleted = 0 AND {}",
        visibility_clause(owner)
    );
    let build = |with_type: bool| {
        let mut sql = String::new();
        let mut args: Vec<SqlValue> = Vec::new();
        for (fragment, values) in conds.iter().chain(type_cond.iter().filter(|_| with_type)) {
            sql.push_str(fragment);
            args.extend(values.iter().cloned());
        }
        (sql, args)
    };
    let order = match q.sort.as_deref() {
        Some("bpm") => format!("{bpm_expr} IS NULL, {bpm_expr}, i.name COLLATE NOCASE"),
        Some("recent") => "i.created_at DESC".into(),
        Some("duration") => "i.duration_ms IS NULL, i.duration_ms".into(),
        _ => "i.name COLLATE NOCASE, i.id".into(),
    };
    let (filter, mut args) = build(true);
    let sql = format!("SELECT {ITEM_COLUMNS} {from}{filter} ORDER BY {order} LIMIT ? OFFSET ?");
    args.push(SqlValue::Integer(limit + 1));
    args.push(SqlValue::Integer(offset));
    // Facet counts only on the first page (the chips show them; later pages reuse them).
    let counts_query = (offset == 0).then(|| {
        let (filter, args) = build(false);
        (
            format!("SELECT i.type, COUNT(*) {from}{filter} GROUP BY i.type"),
            args,
        )
    });
    let interpreted = parsed.has_tempo().then(|| {
        let window = parsed.bpm.or_else(|| parsed.loose.first().map(|(_, w)| *w));
        json!({
            "text": parsed.words.join(" "),
            "bpmMin": window.map(|w| w.0),
            "bpmMax": window.map(|w| w.1),
            "strict": parsed.bpm.is_some(),
        })
    });

    let body = state
        .db
        .call(move |c| {
            let mut stmt = c.prepare(&sql)?;
            let mut items: Vec<Value> = stmt
                .query_map(params_from_iter(args), item_json)?
                .collect::<Result<_, _>>()?;
            let more = items.len() as i64 > limit;
            items.truncate(usize::try_from(limit).unwrap_or(0));
            let mut body = json!({
                "items": items,
                "nextCursor": if more { Some((offset + limit).to_string()) } else { None },
            });
            if let Some((sql, args)) = counts_query {
                let mut stmt = c.prepare(&sql)?;
                let mut counts = serde_json::Map::new();
                for row in stmt.query_map(params_from_iter(args), |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
                })? {
                    let (t, n) = row?;
                    counts.insert(t, json!(n));
                }
                body["countsByType"] = Value::Object(counts);
            }
            if let Some(interpreted) = interpreted {
                body["query"] = interpreted;
            }
            Ok(body)
        })
        .await?;
    Ok(json_response(StatusCode::OK, &body))
}

async fn visible_item(state: &SharedState, id: String, owner: bool) -> ApiResult<Value> {
    state
        .db
        .call(move |c| get_item(c, &id, owner)?.ok_or(ApiError::NotFound("item")))
        .await
}

/// `GET /v1/items/:itemId`
pub async fn get_item_route(
    State(state): State<SharedState>,
    device: Device,
    Path(id): Path<String>,
) -> ApiResult<Response> {
    let item = visible_item(&state, id, device.is_owner()).await?;
    Ok(json_response(StatusCode::OK, &item))
}

/// `GET /v1/items/:itemId/preview` — MVP streams the original file (Opus previews are P2).
pub async fn item_preview(
    State(state): State<SharedState>,
    device: Device,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let item = visible_item(&state, id, device.is_owner()).await?;
    let sha = item["sha256"].as_str().unwrap_or_default().to_string();
    let ext = extension_of(item["path"].as_str().unwrap_or_default());
    let mut resp = serve_file(
        &state.blobs.path(&sha),
        &headers,
        ServeOptions {
            etag: &sha,
            content_type: content_type_for(ext.as_deref()),
            immutable: false,
        },
    )
    .await?;
    resp.headers_mut().insert(
        "x-sarau-preview",
        axum::http::HeaderValue::from_static("original"),
    );
    Ok(resp)
}

/// `GET /v1/items/:itemId/peaks` — waveform peaks + beatgrid from `ssa-analysis`.
pub async fn item_peaks(
    State(state): State<SharedState>,
    device: Device,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let item = visible_item(&state, id, device.is_owner()).await?;
    let Some(sha) = item["derived"]["peaksSha256"].as_str() else {
        return Err(ApiError::NotFound("peaks (item not analysed yet)"));
    };
    serve_file(
        &state.blobs.path(sha),
        &headers,
        ServeOptions {
            etag: sha,
            content_type: "application/json",
            immutable: false,
        },
    )
    .await
}

/// `POST /v1/items/:itemId/reanalyze`
pub async fn reanalyze(
    State(state): State<SharedState>,
    device: Device,
    Path(id): Path<String>,
) -> ApiResult<Response> {
    device.require_owner()?;
    let job = state
        .db
        .call(move |c| {
            let audio: Option<String> = c
                .query_row(
                    "SELECT analysis_status FROM items WHERE id = ?1 AND deleted = 0",
                    [&id],
                    |r| r.get(0),
                )
                .optional()?;
            match audio.as_deref() {
                None => Err(ApiError::NotFound("item")),
                Some("unsupported") => Err(ApiError::BadRequest(
                    "not_audio",
                    "item is not decodable audio".into(),
                )),
                Some(_) => Ok(enqueue_analysis(c, &id, None)?),
            }
        })
        .await?;
    state.jobs_notify.notify_one();
    Ok(json_response(
        StatusCode::ACCEPTED,
        &json!({ "jobId": job }),
    ))
}

/// `GET /v1/tags?prefix=`
pub async fn tags(
    State(state): State<SharedState>,
    device: Device,
    Query(q): Query<HashMap<String, String>>,
) -> ApiResult<Response> {
    let owner = device.is_owner();
    let prefix = q
        .get("prefix")
        .cloned()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let body = state
        .db
        .call(move |c| {
            let sql = format!(
                "SELECT t.tag, COUNT(*) FROM item_tags t JOIN items i ON i.id = t.item_id
                 JOIN packs p ON p.id = i.pack_id
                 WHERE i.deleted = 0 AND {} AND t.tag LIKE ? ESCAPE '\\'
                 GROUP BY t.tag ORDER BY t.tag LIMIT 1000",
                visibility_clause(owner)
            );
            let pattern = format!("{}%", prefix.replace('%', "\\%").replace('_', "\\_"));
            let mut stmt = c.prepare(&sql)?;
            let tags = stmt
                .query_map([pattern], |r| {
                    Ok(json!({"tag": r.get::<_, String>(0)?, "count": r.get::<_, i64>(1)?}))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(json!({ "tags": tags }))
        })
        .await?;
    Ok(json_response(StatusCode::OK, &body))
}

/// `GET /v1/changes?since=<cursor>&limit=` — items created/updated/removed after the cursor.
pub async fn changes(
    State(state): State<SharedState>,
    device: Device,
    Query(q): Query<HashMap<String, String>>,
) -> ApiResult<Response> {
    let owner = device.is_owner();
    let since: i64 = q.get("since").and_then(|s| s.parse().ok()).unwrap_or(0);
    let limit: i64 = q
        .get("limit")
        .and_then(|s| s.parse().ok())
        .unwrap_or(500)
        .clamp(1, 2000);
    let body = state
        .db
        .call(move |c| {
            let sql = format!(
                "SELECT {ITEM_COLUMNS}, i.deleted FROM items i JOIN packs p ON p.id = i.pack_id
                 WHERE i.seq > ?1 AND {} ORDER BY i.seq LIMIT ?2",
                visibility_clause(owner)
            );
            let mut stmt = c.prepare(&sql)?;
            let mut upserts = Vec::new();
            let mut removed = Vec::new();
            let mut cursor = since;
            let rows = stmt.query_map(rusqlite::params![since, limit + 1], |r| {
                Ok((item_json(r)?, r.get::<_, bool>(31)?))
            })?;
            let mut count = 0;
            let mut more = false;
            for row in rows {
                let (item, deleted) = row?;
                count += 1;
                if count > limit {
                    more = true;
                    break;
                }
                cursor = item["seq"].as_i64().unwrap_or(cursor);
                if deleted {
                    removed.push(item["id"].clone());
                } else {
                    upserts.push(item);
                }
            }
            Ok(json!({
                "items": upserts,
                "removed": removed,
                "cursor": cursor.to_string(),
                "hasMore": more,
            }))
        })
        .await?;
    Ok(json_response(StatusCode::OK, &body))
}

async fn blob_visible(
    state: &SharedState,
    sha: &str,
    device: &Device,
) -> ApiResult<Option<String>> {
    // Returns the content type hint (from a referencing item's extension) when visible.
    let sha = sha.to_string();
    let owner = device.is_owner();
    let user = device.user_id.clone();
    state
        .db
        .call(move |c| {
            let path: Option<String> = c
                .query_row(
                    &format!(
                        "SELECT i.path FROM items i JOIN packs p ON p.id = i.pack_id
                         WHERE (i.sha256 = ?1 OR i.peaks_sha256 = ?1) AND i.deleted = 0 AND {} LIMIT 1",
                        visibility_clause(owner)
                    ),
                    [&sha],
                    |r| r.get(0),
                )
                .optional()?;
            if path.is_some() || owner {
                return Ok(Some(path.unwrap_or_default()));
            }
            // Friends may still read blobs referenced by their own user area.
            let own: bool = c.query_row(
                "SELECT EXISTS(SELECT 1 FROM user_doc_revisions r JOIN user_docs d ON d.id = r.doc_id
                 WHERE d.user_id = ?1 AND r.blob_refs LIKE ?2)",
                rusqlite::params![user, format!("%{sha}%")],
                |r| r.get(0),
            )?;
            Ok(own.then(String::new))
        })
        .await
}

/// `GET|HEAD /v1/blobs/:sha256` — immutable content, `ETag` = sha256, `Range` support.
pub async fn get_blob(
    State(state): State<SharedState>,
    device: Device,
    Path(sha): Path<String>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let sha = sha.to_ascii_lowercase();
    if !is_sha256_hex(&sha) {
        return Err(ApiError::BadRequest(
            "invalid_sha256",
            "expected 64 hex chars".into(),
        ));
    }
    let Some(path_hint) = blob_visible(&state, &sha, &device).await? else {
        return Err(ApiError::NotFound("blob"));
    };
    if !state.blobs.exists(&sha) {
        return Err(ApiError::NotFound("blob"));
    }
    let ext = extension_of(&path_hint);
    serve_file(
        &state.blobs.path(&sha),
        &headers,
        ServeOptions {
            etag: &sha,
            content_type: content_type_for(ext.as_deref()),
            immutable: true,
        },
    )
    .await
}

/// `PUT /v1/blobs/:sha256` — content-addressed upload; the server verifies the hash.
pub async fn put_blob(
    State(state): State<SharedState>,
    device: Device,
    Path(sha): Path<String>,
    headers: HeaderMap,
    body: Body,
) -> ApiResult<Response> {
    device.require_write()?;
    let sha = sha.to_ascii_lowercase();
    if !is_sha256_hex(&sha) {
        return Err(ApiError::BadRequest(
            "invalid_sha256",
            "expected 64 hex chars".into(),
        ));
    }
    if headers.contains_key(header::CONTENT_RANGE) {
        return Err(ApiError::NotImplemented(
            "resumable_upload_unsupported",
            "Content-Range (resumable) blob uploads are not supported yet; send the whole blob"
                .into(),
            json!({}),
        ));
    }
    if let Some(size) = state.blobs.size(&sha) {
        return Ok(json_response(
            StatusCode::OK,
            &json!({ "sha256": sha, "size": size, "created": false }),
        ));
    }
    let limit = state.config.max_upload_bytes;
    let tmp = state.blobs.temp_path();
    let mut file = tokio::fs::File::create(&tmp).await?;
    let mut hasher = Sha256::new();
    let mut size: u64 = 0;
    let mut stream = body.into_data_stream();
    let write_result: ApiResult<()> = async {
        while let Some(chunk) = stream.try_next().await.map_err(|e| {
            ApiError::BadRequest("body_read_failed", format!("failed reading body: {e}"))
        })? {
            size += chunk.len() as u64;
            if size > limit {
                return Err(ApiError::PayloadTooLarge(format!(
                    "blob exceeds {limit} bytes"
                )));
            }
            hasher.update(&chunk);
            file.write_all(&chunk).await?;
        }
        file.sync_all().await?;
        Ok(())
    }
    .await;
    drop(file);
    if let Err(e) = write_result {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(e);
    }
    let actual = hex::encode(hasher.finalize());
    if actual != sha {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(ApiError::Unprocessable(
            "hash_mismatch",
            "uploaded content does not match the sha256 in the URL".into(),
            json!({ "expected": sha, "actual": actual }),
        ));
    }
    let blobs = state.blobs.clone();
    let s2 = sha.clone();
    let created = tokio::task::spawn_blocking(move || blobs.commit_temp(&tmp, &s2)).await??;
    Ok(json_response(
        if created {
            StatusCode::CREATED
        } else {
            StatusCode::OK
        },
        &json!({ "sha256": sha, "size": size, "created": created }),
    ))
}

/// `HEAD /v1/blobs/:sha256` for user uploads: 200 with `Content-Length` if present, else 404.
/// (Separate from GET so clients can check presence of blobs they have not referenced yet.)
pub async fn head_blob(
    State(state): State<SharedState>,
    device: Device,
    Path(sha): Path<String>,
) -> ApiResult<Response> {
    device.require_write()?;
    let sha = sha.to_ascii_lowercase();
    match state.blobs.size(&sha) {
        Some(size) => Ok((
            StatusCode::OK,
            [
                (header::CONTENT_LENGTH, size.to_string()),
                (header::ETAG, format!("\"{sha}\"")),
            ],
        )
            .into_response()),
        None => Ok(StatusCode::NOT_FOUND.into_response()),
    }
}
