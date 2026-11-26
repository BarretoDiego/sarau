//! User area (§5.6): kits, programs, presets, samples and projects of the creative app, with
//! append-only revisions (`If-Match: <rev>` → 409 on conflict), per-device edit leases with
//! expiry (423 when held by another device) and media referenced by SHA-256 (upload missing blobs
//! first: `HEAD /v1/blobs/:sha` → 404 → `PUT /v1/blobs/:sha`).

use std::collections::HashMap;

use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::auth::Device;
use crate::error::{json_response, ApiError, ApiResult};
use crate::http::files::if_none_match;
use crate::state::SharedState;
use crate::util::{is_sha256_hex, iso, new_id, now_ms};

/// Kinds stored under `/v1/me/items`.
pub const ITEM_KINDS: &[&str] = &["kit", "program", "preset", "sample", "instrument"];
/// Max blob references per revision.
const MAX_BODY_BLOBS: usize = 10_000;

/// Which collection a route works on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scope {
    /// `/v1/me/projects/:projectId` (client-chosen id, create-on-PUT).
    Project,
    /// `/v1/me/items/:id` (server id, created by POST).
    Item,
}

impl Scope {
    fn kind_clause(self) -> &'static str {
        match self {
            Self::Project => "kind = 'project'",
            Self::Item => "kind <> 'project'",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Project => "project",
            Self::Item => "user item",
        }
    }
}

#[derive(Debug, Clone)]
struct DocRow {
    id: String,
    kind: String,
    app: Option<String>,
    name: String,
    head_rev: i64,
    created_at: i64,
    updated_at: i64,
}

#[derive(Debug, Clone)]
struct Lease {
    device_id: String,
    device_name: String,
    expires_at: i64,
}

fn load_doc(c: &Connection, user: &str, id: &str, scope: Scope) -> ApiResult<Option<DocRow>> {
    Ok(c.query_row(
        &format!(
            "SELECT id, kind, app, name, head_rev, created_at, updated_at FROM user_docs
             WHERE id = ?1 AND user_id = ?2 AND deleted = 0 AND {}",
            scope.kind_clause()
        ),
        params![id, user],
        |r| {
            Ok(DocRow {
                id: r.get(0)?,
                kind: r.get(1)?,
                app: r.get(2)?,
                name: r.get(3)?,
                head_rev: r.get(4)?,
                created_at: r.get(5)?,
                updated_at: r.get(6)?,
            })
        },
    )
    .optional()?)
}

fn active_lease(c: &Connection, doc_id: &str) -> ApiResult<Option<Lease>> {
    Ok(c.query_row(
        "SELECT device_id, device_name, expires_at FROM leases WHERE doc_id = ?1 AND expires_at > ?2",
        params![doc_id, now_ms()],
        |r| {
            Ok(Lease {
                device_id: r.get(0)?,
                device_name: r.get(1)?,
                expires_at: r.get(2)?,
            })
        },
    )
    .optional()?)
}

fn lease_json(lease: Option<&Lease>, device: &Device) -> Value {
    match lease {
        None => Value::Null,
        Some(l) => json!({
            "deviceId": l.device_id,
            "deviceName": l.device_name,
            "expiresAt": iso(l.expires_at),
            "mine": l.device_id == device.id,
        }),
    }
}

fn check_lease(c: &Connection, doc_id: &str, device: &Device) -> ApiResult<()> {
    match active_lease(c, doc_id)? {
        Some(l) if l.device_id != device.id => Err(ApiError::Locked(
            format!(
                "being edited on '{}'; open read-only or duplicate",
                l.device_name
            ),
            json!({ "lease": lease_json(Some(&l), device) }),
        )),
        _ => Ok(()),
    }
}

/// `(body, blob_refs, name, device_id, created_at)` of one revision.
type Revision = (Value, Vec<String>, String, String, i64);

fn revision(c: &Connection, doc_id: &str, rev: i64) -> ApiResult<Option<Revision>> {
    let row: Option<(String, String, String, String, i64)> = c
        .query_row(
            "SELECT body, blob_refs, name, device_id, created_at FROM user_doc_revisions WHERE doc_id = ?1 AND rev = ?2",
            params![doc_id, rev],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
        )
        .optional()?;
    Ok(match row {
        None => None,
        Some((body, refs, name, device, at)) => Some((
            serde_json::from_str(&body)?,
            serde_json::from_str(&refs)?,
            name,
            device,
            at,
        )),
    })
}

fn doc_json(c: &Connection, doc: &DocRow, device: &Device, with_body: bool) -> ApiResult<Value> {
    let lease = active_lease(c, &doc.id)?;
    let mut v = json!({
        "id": doc.id,
        "kind": doc.kind,
        "app": doc.app,
        "name": doc.name,
        "rev": doc.head_rev,
        "createdAt": iso(doc.created_at),
        "updatedAt": iso(doc.updated_at),
        "lease": lease_json(lease.as_ref(), device),
    });
    if with_body {
        if let Some((body, blobs, _, device_id, _)) = revision(c, &doc.id, doc.head_rev)? {
            v["body"] = body;
            v["blobs"] = json!(blobs);
            v["revDeviceId"] = json!(device_id);
        }
    }
    Ok(v)
}

fn with_etag(status: StatusCode, body: &Value, rev: i64) -> Response {
    let mut resp = json_response(status, body);
    if let Ok(v) = HeaderValue::from_str(&format!("\"{rev}\"")) {
        resp.headers_mut().insert(header::ETAG, v);
    }
    resp
}

/// Parsed `If-Match`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IfMatch {
    Absent,
    Any,
    Rev(i64),
}

fn parse_if_match(headers: &HeaderMap) -> ApiResult<IfMatch> {
    let Some(v) = headers.get(header::IF_MATCH) else {
        return Ok(IfMatch::Absent);
    };
    let s = v
        .to_str()
        .map_err(|_| ApiError::BadRequest("invalid_if_match", "If-Match must be ASCII".into()))?
        .trim()
        .trim_start_matches("W/")
        .trim_matches('"');
    if s == "*" {
        return Ok(IfMatch::Any);
    }
    s.parse::<i64>().map(IfMatch::Rev).map_err(|_| {
        ApiError::BadRequest(
            "invalid_if_match",
            "If-Match must be a revision number".into(),
        )
    })
}

fn valid_doc_id(id: &str) -> ApiResult<()> {
    if !id.is_empty()
        && id.len() <= 80
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        Ok(())
    } else {
        Err(ApiError::BadRequest(
            "invalid_id",
            "id must be 1..80 chars of [A-Za-z0-9_-]".into(),
        ))
    }
}

/// Body of PUT/POST on user documents.
#[derive(Debug, Deserialize)]
pub struct DocBody {
    /// Display name (defaults to the previous one, or the id).
    name: Option<String>,
    /// Owning app/mode (e.g. `sarau`, `sarau.dj`).
    app: Option<String>,
    /// Kind (only for `POST /v1/me/items`).
    kind: Option<String>,
    /// Opaque JSON document (e.g. `project.json`).
    #[serde(default)]
    body: Value,
    /// SHA-256 of every blob the document references.
    #[serde(default)]
    blobs: Vec<String>,
}

fn check_blobs(state: &SharedState, blobs: &[String]) -> ApiResult<Vec<String>> {
    if blobs.len() > MAX_BODY_BLOBS {
        return Err(ApiError::BadRequest(
            "too_many_blobs",
            format!("max {MAX_BODY_BLOBS} blobs"),
        ));
    }
    let mut norm: Vec<String> = blobs
        .iter()
        .map(|b| b.trim().to_ascii_lowercase())
        .collect();
    if let Some(bad) = norm.iter().find(|b| !is_sha256_hex(b)) {
        return Err(ApiError::BadRequest(
            "invalid_sha256",
            format!("invalid blob reference {bad:?}"),
        ));
    }
    norm.sort();
    norm.dedup();
    let missing: Vec<&String> = norm.iter().filter(|b| !state.blobs.exists(b)).collect();
    if !missing.is_empty() {
        return Err(ApiError::Unprocessable(
            "missing_blobs",
            "upload referenced blobs first (PUT /v1/blobs/:sha256)".into(),
            json!({ "missing": missing }),
        ));
    }
    Ok(norm)
}

fn insert_revision(
    c: &Connection,
    doc_id: &str,
    rev: i64,
    name: &str,
    body: &Value,
    blobs: &[String],
    device: &Device,
) -> ApiResult<()> {
    c.execute(
        "INSERT INTO user_doc_revisions (doc_id, rev, name, body, blob_refs, device_id, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            doc_id,
            rev,
            name,
            body.to_string(),
            serde_json::to_string(blobs)?,
            device.id,
            now_ms()
        ],
    )?;
    Ok(())
}

fn clean_name(name: Option<&str>, fallback: &str) -> ApiResult<String> {
    let n = name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback);
    if n.chars().count() > 200 {
        return Err(ApiError::BadRequest(
            "invalid_name",
            "name max 200 chars".into(),
        ));
    }
    Ok(n.to_string())
}

async fn put_doc(
    state: SharedState,
    device: Device,
    id: String,
    scope: Scope,
    headers: HeaderMap,
    body: DocBody,
) -> ApiResult<Response> {
    device.require_write()?;
    valid_doc_id(&id)?;
    let if_match = parse_if_match(&headers)?;
    let blobs = check_blobs(&state, &body.blobs)?;
    let (status, doc) = state
        .db
        .call(move |c| {
            let tx = c.transaction()?;
            let user = device.user_id.clone();
            let existing = load_doc(&tx, &user, &id, scope)?;
            let now = now_ms();
            let result = match existing {
                None => {
                    if scope == Scope::Item {
                        return Err(ApiError::NotFound("user item"));
                    }
                    match if_match {
                        IfMatch::Absent | IfMatch::Rev(0) => {}
                        IfMatch::Any | IfMatch::Rev(_) => {
                            return Err(ApiError::Conflict(
                                "revision_conflict",
                                "project does not exist".into(),
                                json!({ "currentRev": 0 }),
                            ))
                        }
                    }
                    let taken: bool = tx.query_row(
                        "SELECT EXISTS(SELECT 1 FROM user_docs WHERE id = ?1)",
                        [&id],
                        |r| r.get(0),
                    )?;
                    if taken {
                        return Err(ApiError::Conflict(
                            "id_taken",
                            "this id is already used".into(),
                            json!({}),
                        ));
                    }
                    let name = clean_name(body.name.as_deref(), &id)?;
                    tx.execute(
                        "INSERT INTO user_docs (id, user_id, kind, app, name, head_rev, created_at, updated_at)
                         VALUES (?1, ?2, 'project', ?3, ?4, 1, ?5, ?5)",
                        params![id, user, body.app, name, now],
                    )?;
                    insert_revision(&tx, &id, 1, &name, &body.body, &blobs, &device)?;
                    let doc = load_doc(&tx, &user, &id, scope)?.ok_or(ApiError::NotFound("project"))?;
                    (StatusCode::CREATED, doc_json(&tx, &doc, &device, true)?)
                }
                Some(doc) => {
                    check_lease(&tx, &doc.id, &device)?;
                    match if_match {
                        IfMatch::Absent => {
                            return Err(ApiError::PreconditionRequired(format!(
                                "If-Match: <rev> is required to update this {}",
                                scope.label()
                            )))
                        }
                        IfMatch::Rev(r) if r != doc.head_rev => {
                            let current = doc_json(&tx, &doc, &device, true)?;
                            return Err(ApiError::Conflict(
                                "revision_conflict",
                                format!("base revision {r} is stale; current is {}", doc.head_rev),
                                json!({ "currentRev": doc.head_rev, "current": current }),
                            ));
                        }
                        IfMatch::Any | IfMatch::Rev(_) => {}
                    }
                    let rev = doc.head_rev + 1;
                    let name = clean_name(body.name.as_deref(), &doc.name)?;
                    insert_revision(&tx, &doc.id, rev, &name, &body.body, &blobs, &device)?;
                    tx.execute(
                        "UPDATE user_docs SET head_rev = ?2, name = ?3, app = COALESCE(?4, app), updated_at = ?5 WHERE id = ?1",
                        params![doc.id, rev, name, body.app, now],
                    )?;
                    let doc = load_doc(&tx, &user, &doc.id, scope)?.ok_or(ApiError::NotFound("doc"))?;
                    (StatusCode::OK, doc_json(&tx, &doc, &device, true)?)
                }
            };
            tx.commit()?;
            Ok(result)
        })
        .await?;
    let rev = doc["rev"].as_i64().unwrap_or(0);
    Ok(with_etag(status, &doc, rev))
}

async fn get_doc(
    state: SharedState,
    device: Device,
    id: String,
    scope: Scope,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let doc = state
        .db
        .call(move |c| {
            let doc = load_doc(c, &device.user_id, &id, scope)?
                .ok_or(ApiError::NotFound(scope.label()))?;
            doc_json(c, &doc, &device, true)
        })
        .await?;
    let rev = doc["rev"].as_i64().unwrap_or(0);
    if if_none_match(&headers, &rev.to_string()) {
        let mut resp = StatusCode::NOT_MODIFIED.into_response();
        if let Ok(v) = HeaderValue::from_str(&format!("\"{rev}\"")) {
            resp.headers_mut().insert(header::ETAG, v);
        }
        return Ok(resp);
    }
    Ok(with_etag(StatusCode::OK, &doc, rev))
}

async fn list_docs(
    state: SharedState,
    device: Device,
    scope: Scope,
    q: HashMap<String, String>,
) -> ApiResult<Response> {
    let docs = state
        .db
        .call(move |c| {
            let mut sql = format!(
                "SELECT id FROM user_docs WHERE user_id = ?1 AND deleted = 0 AND {}",
                scope.kind_clause()
            );
            let mut args = vec![device.user_id.clone()];
            if let Some(app) = q.get("app").filter(|s| !s.is_empty()) {
                sql.push_str(" AND app = ?2");
                args.push(app.clone());
            } else if let Some(kind) = q.get("kind").filter(|s| !s.is_empty()) {
                sql.push_str(" AND kind = ?2");
                args.push(kind.clone());
            }
            sql.push_str(" ORDER BY updated_at DESC LIMIT 1000");
            let ids: Vec<String> = c
                .prepare(&sql)?
                .query_map(rusqlite::params_from_iter(args), |r| r.get(0))?
                .collect::<Result<_, _>>()?;
            let mut out = Vec::new();
            for id in ids {
                if let Some(doc) = load_doc(c, &device.user_id, &id, scope)? {
                    out.push(doc_json(c, &doc, &device, false)?);
                }
            }
            Ok(out)
        })
        .await?;
    let key = match scope {
        Scope::Project => "projects",
        Scope::Item => "items",
    };
    Ok(json_response(StatusCode::OK, &json!({ key: docs })))
}

async fn list_revisions(
    state: SharedState,
    device: Device,
    id: String,
    scope: Scope,
) -> ApiResult<Response> {
    let revs = state
        .db
        .call(move |c| {
            load_doc(c, &device.user_id, &id, scope)?.ok_or(ApiError::NotFound(scope.label()))?;
            let mut stmt = c.prepare(
                "SELECT rev, name, device_id, created_at, blob_refs FROM user_doc_revisions WHERE doc_id = ?1 ORDER BY rev DESC",
            )?;
            let rows = stmt
                .query_map([&id], |r| {
                    let refs: String = r.get(4)?;
                    let n = serde_json::from_str::<Vec<String>>(&refs).map(|v| v.len()).unwrap_or(0);
                    Ok(json!({
                        "rev": r.get::<_, i64>(0)?,
                        "name": r.get::<_, String>(1)?,
                        "deviceId": r.get::<_, String>(2)?,
                        "createdAt": iso(r.get(3)?),
                        "blobCount": n,
                    }))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .await?;
    Ok(json_response(StatusCode::OK, &json!({ "revisions": revs })))
}

async fn get_revision(
    state: SharedState,
    device: Device,
    id: String,
    rev: i64,
    scope: Scope,
) -> ApiResult<Response> {
    let body = state
        .db
        .call(move |c| {
            load_doc(c, &device.user_id, &id, scope)?.ok_or(ApiError::NotFound(scope.label()))?;
            let (body, blobs, name, dev, at) =
                revision(c, &id, rev)?.ok_or(ApiError::NotFound("revision"))?;
            Ok(json!({
                "id": id, "rev": rev, "name": name, "deviceId": dev, "createdAt": iso(at),
                "body": body, "blobs": blobs,
            }))
        })
        .await?;
    Ok(with_etag(StatusCode::OK, &body, rev))
}

async fn doc_manifest(
    state: SharedState,
    device: Device,
    id: String,
    scope: Scope,
) -> ApiResult<Response> {
    let (rev, blobs) = state
        .db
        .call(move |c| {
            let doc = load_doc(c, &device.user_id, &id, scope)?
                .ok_or(ApiError::NotFound(scope.label()))?;
            let (_, blobs, _, _, _) =
                revision(c, &doc.id, doc.head_rev)?.ok_or(ApiError::NotFound("revision"))?;
            Ok((doc.head_rev, blobs))
        })
        .await?;
    let entries: Vec<Value> = blobs
        .iter()
        .map(|sha| json!({ "sha256": sha, "size": state.blobs.size(sha), "present": state.blobs.exists(sha) }))
        .collect();
    Ok(json_response(
        StatusCode::OK,
        &json!({ "rev": rev, "blobs": entries }),
    ))
}

/// Body of `POST …/lease`.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaseBody {
    ttl_secs: Option<i64>,
}

async fn acquire_lease(
    state: SharedState,
    device: Device,
    id: String,
    scope: Scope,
    body: LeaseBody,
) -> ApiResult<Response> {
    device.require_write()?;
    let max_ttl = state.config.lease_ttl_secs.max(10);
    let ttl = body.ttl_secs.unwrap_or(max_ttl).clamp(10, max_ttl.max(600));
    let lease = state
        .db
        .call(move |c| {
            let tx = c.transaction()?;
            let doc = load_doc(&tx, &device.user_id, &id, scope)?.ok_or(ApiError::NotFound(scope.label()))?;
            check_lease(&tx, &doc.id, &device)?;
            let expires = now_ms() + ttl * 1000;
            tx.execute(
                "INSERT INTO leases (doc_id, device_id, device_name, expires_at) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT (doc_id) DO UPDATE SET device_id = excluded.device_id,
                   device_name = excluded.device_name, expires_at = excluded.expires_at",
                params![doc.id, device.id, device.name, expires],
            )?;
            let l = active_lease(&tx, &doc.id)?;
            let v = json!({ "rev": doc.head_rev, "lease": lease_json(l.as_ref(), &device) });
            tx.commit()?;
            Ok(v)
        })
        .await?;
    Ok(json_response(StatusCode::OK, &lease))
}

async fn release_lease(
    state: SharedState,
    device: Device,
    id: String,
    scope: Scope,
    q: HashMap<String, String>,
) -> ApiResult<Response> {
    device.require_write()?;
    let force = matches!(q.get("force").map(String::as_str), Some("1" | "true"));
    state
        .db
        .call(move |c| {
            let doc = load_doc(c, &device.user_id, &id, scope)?
                .ok_or(ApiError::NotFound(scope.label()))?;
            if !force {
                check_lease(c, &doc.id, &device)?;
            }
            c.execute("DELETE FROM leases WHERE doc_id = ?1", [&doc.id])?;
            Ok(())
        })
        .await?;
    Ok(json_response(StatusCode::OK, &json!({ "ok": true })))
}

async fn delete_doc(
    state: SharedState,
    device: Device,
    id: String,
    scope: Scope,
) -> ApiResult<Response> {
    device.require_write()?;
    state
        .db
        .call(move |c| {
            let doc = load_doc(c, &device.user_id, &id, scope)?
                .ok_or(ApiError::NotFound(scope.label()))?;
            check_lease(c, &doc.id, &device)?;
            c.execute(
                "UPDATE user_docs SET deleted = 1, updated_at = ?2 WHERE id = ?1",
                params![doc.id, now_ms()],
            )?;
            c.execute("DELETE FROM leases WHERE doc_id = ?1", [&doc.id])?;
            Ok(())
        })
        .await?;
    Ok(json_response(StatusCode::OK, &json!({ "ok": true })))
}

// ---- Projects -------------------------------------------------------------------------------

/// `GET /v1/me/projects?app=`
pub async fn list_projects(
    State(s): State<SharedState>,
    d: Device,
    Query(q): Query<HashMap<String, String>>,
) -> ApiResult<Response> {
    list_docs(s, d, Scope::Project, q).await
}
/// `GET /v1/me/projects/:id`
pub async fn get_project(
    State(s): State<SharedState>,
    d: Device,
    Path(id): Path<String>,
    h: HeaderMap,
) -> ApiResult<Response> {
    get_doc(s, d, id, Scope::Project, h).await
}
/// `PUT /v1/me/projects/:id` (create with no `If-Match`; update with `If-Match: <rev>`)
pub async fn put_project(
    State(s): State<SharedState>,
    d: Device,
    Path(id): Path<String>,
    h: HeaderMap,
    Json(b): Json<DocBody>,
) -> ApiResult<Response> {
    put_doc(s, d, id, Scope::Project, h, b).await
}
/// `DELETE /v1/me/projects/:id`
pub async fn delete_project(
    State(s): State<SharedState>,
    d: Device,
    Path(id): Path<String>,
) -> ApiResult<Response> {
    delete_doc(s, d, id, Scope::Project).await
}
/// `GET /v1/me/projects/:id/revisions`
pub async fn project_revisions(
    State(s): State<SharedState>,
    d: Device,
    Path(id): Path<String>,
) -> ApiResult<Response> {
    list_revisions(s, d, id, Scope::Project).await
}
/// `GET /v1/me/projects/:id/revisions/:rev`
pub async fn project_revision(
    State(s): State<SharedState>,
    d: Device,
    Path((id, rev)): Path<(String, i64)>,
) -> ApiResult<Response> {
    get_revision(s, d, id, rev, Scope::Project).await
}
/// `GET /v1/me/projects/:id/manifest`
pub async fn project_manifest(
    State(s): State<SharedState>,
    d: Device,
    Path(id): Path<String>,
) -> ApiResult<Response> {
    doc_manifest(s, d, id, Scope::Project).await
}
/// `POST /v1/me/projects/:id/lease`
pub async fn project_lease(
    State(s): State<SharedState>,
    d: Device,
    Path(id): Path<String>,
    b: Option<Json<LeaseBody>>,
) -> ApiResult<Response> {
    acquire_lease(s, d, id, Scope::Project, b.map(|j| j.0).unwrap_or_default()).await
}
/// `DELETE /v1/me/projects/:id/lease[?force=1]`
pub async fn project_unlease(
    State(s): State<SharedState>,
    d: Device,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> ApiResult<Response> {
    release_lease(s, d, id, Scope::Project, q).await
}

// ---- User items (kits, programs, presets, samples, instruments) ----------------------------

/// `GET /v1/me/items?kind=&app=`
pub async fn list_user_items(
    State(s): State<SharedState>,
    d: Device,
    Query(q): Query<HashMap<String, String>>,
) -> ApiResult<Response> {
    list_docs(s, d, Scope::Item, q).await
}

/// `POST /v1/me/items` — `{kind, name, app?, body, blobs}` → 201 with `rev: 1`.
pub async fn create_user_item(
    State(state): State<SharedState>,
    device: Device,
    Json(body): Json<DocBody>,
) -> ApiResult<Response> {
    device.require_write()?;
    let kind = body.kind.clone().unwrap_or_default();
    if !ITEM_KINDS.contains(&kind.as_str()) {
        return Err(ApiError::BadRequest(
            "invalid_kind",
            format!("kind must be one of {}", ITEM_KINDS.join(", ")),
        ));
    }
    let blobs = check_blobs(&state, &body.blobs)?;
    let doc = state
        .db
        .call(move |c| {
            let tx = c.transaction()?;
            let id = new_id("usr");
            let name = clean_name(body.name.as_deref(), &kind)?;
            let now = now_ms();
            tx.execute(
                "INSERT INTO user_docs (id, user_id, kind, app, name, head_rev, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?6)",
                params![id, device.user_id, kind, body.app, name, now],
            )?;
            insert_revision(&tx, &id, 1, &name, &body.body, &blobs, &device)?;
            let doc = load_doc(&tx, &device.user_id, &id, Scope::Item)?.ok_or(ApiError::NotFound("user item"))?;
            let v = doc_json(&tx, &doc, &device, true)?;
            tx.commit()?;
            Ok(v)
        })
        .await?;
    Ok(with_etag(StatusCode::CREATED, &doc, 1))
}
/// `GET /v1/me/items/:id`
pub async fn get_user_item(
    State(s): State<SharedState>,
    d: Device,
    Path(id): Path<String>,
    h: HeaderMap,
) -> ApiResult<Response> {
    get_doc(s, d, id, Scope::Item, h).await
}
/// `PUT /v1/me/items/:id` (`If-Match: <rev>` required)
pub async fn put_user_item(
    State(s): State<SharedState>,
    d: Device,
    Path(id): Path<String>,
    h: HeaderMap,
    Json(b): Json<DocBody>,
) -> ApiResult<Response> {
    put_doc(s, d, id, Scope::Item, h, b).await
}
/// `DELETE /v1/me/items/:id`
pub async fn delete_user_item(
    State(s): State<SharedState>,
    d: Device,
    Path(id): Path<String>,
) -> ApiResult<Response> {
    delete_doc(s, d, id, Scope::Item).await
}
/// `GET /v1/me/items/:id/revisions`
pub async fn user_item_revisions(
    State(s): State<SharedState>,
    d: Device,
    Path(id): Path<String>,
) -> ApiResult<Response> {
    list_revisions(s, d, id, Scope::Item).await
}
/// `GET /v1/me/items/:id/revisions/:rev`
pub async fn user_item_revision(
    State(s): State<SharedState>,
    d: Device,
    Path((id, rev)): Path<(String, i64)>,
) -> ApiResult<Response> {
    get_revision(s, d, id, rev, Scope::Item).await
}
/// `GET /v1/me/items/:id/manifest`
pub async fn user_item_manifest(
    State(s): State<SharedState>,
    d: Device,
    Path(id): Path<String>,
) -> ApiResult<Response> {
    doc_manifest(s, d, id, Scope::Item).await
}
/// `POST /v1/me/items/:id/lease`
pub async fn user_item_lease(
    State(s): State<SharedState>,
    d: Device,
    Path(id): Path<String>,
    b: Option<Json<LeaseBody>>,
) -> ApiResult<Response> {
    acquire_lease(s, d, id, Scope::Item, b.map(|j| j.0).unwrap_or_default()).await
}
/// `DELETE /v1/me/items/:id/lease[?force=1]`
pub async fn user_item_unlease(
    State(s): State<SharedState>,
    d: Device,
    Path(id): Path<String>,
    Query(q): Query<HashMap<String, String>>,
) -> ApiResult<Response> {
    release_lease(s, d, id, Scope::Item, q).await
}
