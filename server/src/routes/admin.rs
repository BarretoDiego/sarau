//! Admin (4562) and worker (4561) routes. Access: loopback without `X-Forwarded-For` (i.e. not
//! via `tailscale serve`/Caddy) or an owner device token — same rule as the kit's admin routes.

use std::collections::HashMap;
use std::net::SocketAddr;

use axum::extract::{ConnectInfo, FromRequestParts, Query, State};
use axum::http::request::Parts;
use axum::http::StatusCode;
use axum::response::Response;
use axum::Json;
use selfstream_kit::pairing::DeviceRole;
use selfstream_kit::server::{extract_bearer, is_loopback_addr};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::catalog::{PackMeta, LICENSES};
use crate::error::{json_response, ApiError, ApiResult};
use crate::ingest::{ingest_inbox, ImportRequest};
use crate::state::SharedState;
use crate::util::iso;
use crate::worker::job_counts;

/// Proof of admin access.
pub struct Admin;

impl FromRequestParts<SharedState> for Admin {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &SharedState) -> Result<Self, ApiError> {
        let remote = parts
            .extensions
            .get::<ConnectInfo<SocketAddr>>()
            .map(|c| c.0);
        let forwarded = parts
            .headers
            .get("x-forwarded-for")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|s| !s.trim().is_empty());
        if is_loopback_addr(remote) && !forwarded {
            return Ok(Self);
        }
        let token = extract_bearer(&parts.headers).ok_or(ApiError::Unauthorized)?;
        match state.pairing.authenticate_token(&token) {
            Some(d) if d.role == DeviceRole::Owner => Ok(Self),
            Some(_) => Err(ApiError::Forbidden(
                "Admin access restricted to localhost or owner.".into(),
            )),
            None => Err(ApiError::Unauthorized),
        }
    }
}

/// Body of `POST /v1/admin/inbox/import`.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxBody {
    license: Option<String>,
    share_with_friends: Option<bool>,
    author: Option<String>,
}

/// `POST /v1/admin/inbox/import` — imports everything dropped in `<data>/inbox`.
pub async fn import_inbox(
    State(state): State<SharedState>,
    _admin: Admin,
    body: Option<Json<InboxBody>>,
) -> ApiResult<Response> {
    let body = body.map(|b| b.0).unwrap_or_default();
    let license = body.license.unwrap_or_else(|| "unknown".into());
    if !LICENSES.contains(&license.as_str()) {
        return Err(ApiError::BadRequest(
            "invalid_license",
            format!("license must be one of {}", LICENSES.join(", ")),
        ));
    }
    let req = ImportRequest {
        user_id: "owner".into(),
        source_kind: "inbox",
        pack_id: None,
        pack: PackMeta {
            name: String::new(),
            author: body.author,
            license,
            attribution: None,
            share_with_friends: body.share_with_friends.unwrap_or(false),
        },
        tags: Vec::new(),
        type_override: None,
    };
    let st = state.clone();
    let reports = tokio::task::spawn_blocking(move || ingest_inbox(&st, req)).await??;
    state.jobs_notify.notify_one();
    Ok(json_response(
        StatusCode::OK,
        &json!({ "imports": reports }),
    ))
}

/// `GET /v1/admin/stats`
pub async fn stats(State(state): State<SharedState>, _admin: Admin) -> ApiResult<Response> {
    let jobs = job_counts(&state).await?;
    let mut body = state
        .db
        .call(|c| {
            let q = |sql: &str| c.query_row(sql, [], |r| r.get::<_, i64>(0));
            Ok(json!({
                "packs": q("SELECT COUNT(*) FROM packs")?,
                "items": q("SELECT COUNT(*) FROM items WHERE deleted = 0")?,
                "itemBytes": q("SELECT COALESCE(SUM(size), 0) FROM items WHERE deleted = 0")?,
                "userDocs": q("SELECT COUNT(*) FROM user_docs WHERE deleted = 0")?,
                "vitrolaAnalyses": q("SELECT COUNT(*) FROM vitrola_analysis")?,
            }))
        })
        .await?;
    body["jobs"] = jobs;
    body["devices"] = json!(state.pairing.devices().len());
    Ok(json_response(StatusCode::OK, &body))
}

/// `GET /v1/admin/jobs?status=failed`
pub async fn list_jobs(
    State(state): State<SharedState>,
    _admin: Admin,
    Query(q): Query<HashMap<String, String>>,
) -> ApiResult<Response> {
    let status = q.get("status").cloned().unwrap_or_else(|| "failed".into());
    let jobs = state
        .db
        .call(move |c| {
            let mut stmt = c.prepare(
                "SELECT id, kind, item_id, status, attempts, error, created_at FROM jobs WHERE status = ?1 ORDER BY created_at DESC LIMIT 500",
            )?;
            let rows = stmt
                .query_map([status], |r| {
                    Ok(json!({
                        "id": r.get::<_, String>(0)?, "kind": r.get::<_, String>(1)?,
                        "itemId": r.get::<_, Option<String>>(2)?, "status": r.get::<_, String>(3)?,
                        "attempts": r.get::<_, i64>(4)?, "error": r.get::<_, Option<String>>(5)?,
                        "createdAt": iso(r.get(6)?),
                    }))
                })?
                .collect::<Result<Vec<Value>, _>>()?;
            Ok(rows)
        })
        .await?;
    Ok(json_response(StatusCode::OK, &json!({ "jobs": jobs })))
}

/// `POST /v1/admin/jobs/retry-failed`
pub async fn retry_failed(State(state): State<SharedState>, _admin: Admin) -> ApiResult<Response> {
    let n = state
        .db
        .call(|c| {
            Ok(c.execute(
                "UPDATE jobs SET status = 'queued', error = NULL WHERE status = 'failed'",
                [],
            )?)
        })
        .await?;
    state.jobs_notify.notify_one();
    Ok(json_response(StatusCode::OK, &json!({ "requeued": n })))
}

/// `GET /v1/worker/status` (worker listener)
pub async fn worker_status(State(state): State<SharedState>, _admin: Admin) -> ApiResult<Response> {
    let jobs = job_counts(&state).await?;
    Ok(json_response(
        StatusCode::OK,
        &json!({
            "analysis": crate::analysis::ENABLED,
            "analyzer": crate::analysis::ANALYZER,
            "workers": state.config.analysis_workers,
            "jobs": jobs,
        }),
    ))
}
