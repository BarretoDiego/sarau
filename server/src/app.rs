//! Router assembly for the three listeners and mesh URL detection.

use std::sync::Arc;

use axum::extract::DefaultBodyLimit;
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::Router;
use selfstream_kit::discovery::{parse_tailscale_network_info, SUITE_MANIFEST_PATH};
use selfstream_kit::server::{suite_router, QrConfig, SuiteServerOptions};
use serde_json::{json, Value};

use crate::auth::Device;
use crate::error::{json_response, ApiResult};
use crate::manifest;
use crate::routes::{admin, catalog, imports, instruments, me, user_area, vitrola};
use crate::state::SharedState;

const JSON_DOC_LIMIT: usize = 32 * 1024 * 1024;
const ANALYSIS_LIMIT: usize = 8 * 1024 * 1024;

/// Manifest for the worker listener, which does not mount the kit router (no pairing there).
async fn worker_manifest() -> Response {
    let body = manifest::sarau_manifest()
        .and_then(|m| serde_json::to_vec(&m).map_err(|e| e.to_string()))
        .unwrap_or_default();
    (
        StatusCode::OK,
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json; charset=utf-8"),
            ),
            (header::CACHE_CONTROL, HeaderValue::from_static("no-cache")),
        ],
        body,
    )
        .into_response()
}

async fn capabilities(_device: Device) -> ApiResult<Response> {
    Ok(json_response(
        StatusCode::OK,
        &json!({ "capabilities": manifest::capability_map() }),
    ))
}

/// The kit's suite router (health + all Pairing v2 routes) bound to this state's pairing store.
pub fn kit_router(state: &SharedState, qr_urls: Vec<String>) -> Result<Router, String> {
    let mut opts = SuiteServerOptions::new(manifest::sarau_manifest()?, state.pairing.clone());
    opts.server_name = Some(state.config.server_name.clone());
    opts.qr = Some(QrConfig {
        scheme: None,
        name: Some(state.config.server_name.clone()),
        urls: Arc::new(move || qr_urls.clone()),
        fp: None,
    });
    suite_router(opts)
}

/// Hub API (port 4560 → 8560): everything clients use.
pub fn hub_router(state: &SharedState, qr_urls: Vec<String>) -> Result<Router, String> {
    let upload_limit = usize::try_from(state.config.max_upload_bytes).unwrap_or(usize::MAX);
    let api = Router::new()
        .route("/v1/capabilities", get(capabilities))
        // Catalog
        .route("/v1/packs", get(catalog::list_packs))
        .route("/v1/packs/{id}", get(catalog::get_pack))
        .route("/v1/packs/{id}/manifest", get(catalog::pack_manifest))
        .route("/v1/items", get(catalog::search_items))
        .route("/v1/items/{id}", get(catalog::get_item_route))
        .route("/v1/items/{id}/preview", get(catalog::item_preview))
        .route("/v1/items/{id}/peaks", get(catalog::item_peaks))
        .route("/v1/items/{id}/reanalyze", post(catalog::reanalyze))
        .route(
            "/v1/items/{id}/instrument",
            get(instruments::item_instrument),
        )
        .route("/v1/instruments", get(instruments::list_instruments))
        .route("/v1/tags", get(catalog::tags))
        .route("/v1/changes", get(catalog::changes))
        .route(
            "/v1/blobs/{sha}",
            get(catalog::get_blob)
                .head(catalog::head_blob)
                .put(catalog::put_blob),
        )
        // Imports & jobs
        .route(
            "/v1/imports",
            post(imports::create_import).layer(DefaultBodyLimit::max(upload_limit)),
        )
        .route("/v1/imports/{id}", get(imports::get_import))
        .route("/v1/jobs/stems", post(imports::stems_job))
        .route(
            "/v1/jobs/analyze-vitrola",
            post(imports::analyze_vitrola_job),
        )
        .route("/v1/jobs/{id}", get(imports::get_job))
        // Favorites & collections
        .route("/v1/me", get(me::me))
        .route("/v1/me/favorites", get(me::list_favorites))
        .route(
            "/v1/me/favorites/{item}",
            put(me::put_favorite).delete(me::delete_favorite),
        )
        .route(
            "/v1/me/collections",
            get(me::list_collections).post(me::create_collection),
        )
        .route(
            "/v1/me/collections/{id}",
            get(me::get_collection)
                .patch(me::rename_collection)
                .delete(me::delete_collection),
        )
        .route(
            "/v1/me/collections/{id}/items/{item}",
            put(me::add_collection_item).delete(me::remove_collection_item),
        )
        // User area
        .route("/v1/me/projects", get(user_area::list_projects))
        .route(
            "/v1/me/projects/{id}",
            get(user_area::get_project)
                .put(user_area::put_project)
                .delete(user_area::delete_project)
                .layer(DefaultBodyLimit::max(JSON_DOC_LIMIT)),
        )
        .route(
            "/v1/me/projects/{id}/revisions",
            get(user_area::project_revisions),
        )
        .route(
            "/v1/me/projects/{id}/revisions/{rev}",
            get(user_area::project_revision),
        )
        .route(
            "/v1/me/projects/{id}/manifest",
            get(user_area::project_manifest),
        )
        .route(
            "/v1/me/projects/{id}/lease",
            post(user_area::project_lease).delete(user_area::project_unlease),
        )
        .route(
            "/v1/me/items",
            get(user_area::list_user_items)
                .post(user_area::create_user_item)
                .layer(DefaultBodyLimit::max(JSON_DOC_LIMIT)),
        )
        .route(
            "/v1/me/items/{id}",
            get(user_area::get_user_item)
                .put(user_area::put_user_item)
                .delete(user_area::delete_user_item)
                .layer(DefaultBodyLimit::max(JSON_DOC_LIMIT)),
        )
        .route(
            "/v1/me/items/{id}/revisions",
            get(user_area::user_item_revisions),
        )
        .route(
            "/v1/me/items/{id}/revisions/{rev}",
            get(user_area::user_item_revision),
        )
        .route(
            "/v1/me/items/{id}/manifest",
            get(user_area::user_item_manifest),
        )
        .route(
            "/v1/me/items/{id}/lease",
            post(user_area::user_item_lease).delete(user_area::user_item_unlease),
        )
        // Vitrola analysis cache
        .route("/v1/vitrola-analysis", get(vitrola::sync_analysis))
        .route(
            "/v1/vitrola-analysis/batch",
            post(vitrola::batch_analysis).layer(DefaultBodyLimit::max(ANALYSIS_LIMIT)),
        )
        .route(
            "/v1/vitrola-analysis/{song}",
            get(vitrola::get_analysis)
                .put(vitrola::put_analysis)
                .layer(DefaultBodyLimit::max(ANALYSIS_LIMIT)),
        )
        .with_state(state.clone());
    let kit = kit_router(state, qr_urls)?;
    Ok(api.fallback_service(kit))
}

/// Worker listener (4561 → 8561): health, manifest and job status.
pub fn worker_router(state: &SharedState) -> Router {
    Router::new()
        .route(SUITE_MANIFEST_PATH, get(worker_manifest))
        .route(
            "/healthz",
            get(|| async { axum::Json(json!({ "ok": true })) }),
        )
        .route("/v1/worker/status", get(admin::worker_status))
        .with_state(state.clone())
}

/// Admin listener (4562 → 8562): pairing admin (kit), inbox import, stats, failed jobs.
pub fn admin_router(state: &SharedState, qr_urls: Vec<String>) -> Result<Router, String> {
    let api = Router::new()
        .route("/v1/admin/inbox/import", post(admin::import_inbox))
        .route("/v1/admin/stats", get(admin::stats))
        .route("/v1/admin/jobs", get(admin::list_jobs))
        .route("/v1/admin/jobs/retry-failed", post(admin::retry_failed))
        .with_state(state.clone());
    Ok(api.fallback_service(kit_router(state, qr_urls)?))
}

/// Public HTTPS URLs for the pairing QR: `SARAU_PUBLIC_URLS`, else the mesh name of this node
/// read from `tailscale status --json` (`Self.DNSName` under the dynamic `MagicDNSSuffix`; works
/// for Tailscale and Headscale; `*.ts.net` is never assumed).
pub async fn public_urls(state: &SharedState) -> Vec<String> {
    let cfg = &state.config;
    if !cfg.public_urls.is_empty() {
        return cfg.public_urls.clone();
    }
    let bin = cfg
        .tailscale_bin
        .clone()
        .or_else(|| std::env::var("TAILSCALE_BIN").ok())
        .unwrap_or_else(|| "tailscale".into());
    let Ok(out) = tokio::process::Command::new(bin)
        .args(["status", "--json"])
        .output()
        .await
    else {
        return Vec::new();
    };
    if !out.status.success() {
        return Vec::new();
    }
    let raw = String::from_utf8_lossy(&out.stdout);
    mesh_url_from_status(&raw, cfg.public_port_hub)
        .into_iter()
        .collect()
}

/// Builds `https://<self dns name>:<port>` from `tailscale status --json` output.
pub fn mesh_url_from_status(raw: &str, port: u16) -> Option<String> {
    let suffix = parse_tailscale_network_info(raw).ok()?.magic_dns_suffix?;
    let v: Value = serde_json::from_str(raw).ok()?;
    let dns = v["Self"]["DNSName"]
        .as_str()?
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if dns.ends_with(&format!(".{suffix}")) {
        Some(format!("https://{dns}:{port}"))
    } else {
        None
    }
}
