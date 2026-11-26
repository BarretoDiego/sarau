//! Instruments API (`docs/instrument-zones.md` §1): `GET /v1/instruments` and
//! `GET /v1/items/{id}/instrument`. SFZ files are parsed on demand and cached in memory by
//! (item, SFZ sha256, pack fingerprint).

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::Response;
use rusqlite::Connection;
use serde_json::{json, Value};

use crate::auth::Device;
use crate::catalog::visibility_clause;
use crate::error::{json_response, ApiError, ApiResult};
use crate::instruments::{
    decode_text, family, fingerprint, license_label, resolve_sfz, PackFile, PackIndex, Resolved,
};
use crate::sfz;
use crate::state::{AppState, SharedState};
use crate::util::extension_of;

/// One visible `type = instrument` item.
#[derive(Debug, Clone)]
struct InstrumentRow {
    item_id: String,
    name: String,
    path: String,
    sha256: String,
    pack_id: String,
    pack_name: String,
    license: String,
    attribution: Option<String>,
    tags: Vec<String>,
    pack_fingerprint: String,
}

impl InstrumentRow {
    fn family(&self) -> &'static str {
        family(&self.pack_name, &self.name, &self.tags)
    }

    /// Changes whenever the resolved zones may change (`docs/instrument-zones.md` §1).
    fn fingerprint(&self) -> String {
        fingerprint(&self.sha256, &self.pack_fingerprint, self.family())
    }

    fn is_sfz(&self) -> bool {
        extension_of(&self.path).as_deref() == Some("sfz")
    }
}

fn instrument_rows(
    conn: &Connection,
    owner: bool,
    only: Option<&str>,
) -> rusqlite::Result<Vec<InstrumentRow>> {
    let mut sql = format!(
        "SELECT i.id, i.name, i.path, i.sha256, i.pack_id, p.name, p.license, p.attribution,
            (SELECT group_concat(tag, char(31)) FROM item_tags t WHERE t.item_id = i.id),
            (SELECT COUNT(*) || ':' || COALESCE(MAX(j.seq), 0) FROM items j WHERE j.pack_id = i.pack_id AND j.deleted = 0)
         FROM items i JOIN packs p ON p.id = i.pack_id
         WHERE i.type = 'instrument' AND i.deleted = 0 AND {}",
        visibility_clause(owner)
    );
    if only.is_some() {
        sql.push_str(" AND i.id = ?1");
    }
    sql.push_str(" ORDER BY p.name COLLATE NOCASE, i.name COLLATE NOCASE, i.id");
    let mut stmt = conn.prepare(&sql)?;
    let map = |r: &rusqlite::Row<'_>| {
        let tags: Option<String> = r.get(8)?;
        Ok(InstrumentRow {
            item_id: r.get(0)?,
            name: r.get(1)?,
            path: r.get(2)?,
            sha256: r.get(3)?,
            pack_id: r.get(4)?,
            pack_name: r.get(5)?,
            license: r.get(6)?,
            attribution: r.get(7)?,
            tags: tags
                .map(|t| t.split('\u{1f}').map(ToOwned::to_owned).collect())
                .unwrap_or_default(),
            pack_fingerprint: r.get(9)?,
        })
    };
    let rows = match only {
        Some(id) => stmt.query_map([id], map)?.collect(),
        None => stmt.query_map([], map)?.collect(),
    };
    rows
}

fn pack_files(conn: &Connection, pack_id: &str) -> rusqlite::Result<Vec<PackFile>> {
    let mut stmt = conn.prepare(
        "SELECT id, path, sha256, size, container, type FROM items WHERE pack_id = ?1 AND deleted = 0",
    )?;
    let rows = stmt
        .query_map([pack_id], |r| {
            Ok(PackFile {
                item_id: r.get(0)?,
                path: r.get(1)?,
                sha256: r.get(2)?,
                size: u64::try_from(r.get::<_, i64>(3)?).unwrap_or(0),
                container: r.get(4)?,
                item_type: r.get(5)?,
            })
        })?
        .collect();
    rows
}

/// Reads at most [`sfz::MAX_SFZ_BYTES`] + 1 bytes: a larger file is never loaded whole, and the
/// parser rejects the oversized text with a warning.
fn read_limited(path: &std::path::Path) -> std::io::Result<Vec<u8>> {
    use std::io::Read;
    let mut bytes = Vec::new();
    std::fs::File::open(path)?
        .take(sfz::MAX_SFZ_BYTES + 1)
        .read_to_end(&mut bytes)?;
    Ok(bytes)
}

/// Resolves (or fetches from cache) one SFZ instrument. Blocking.
fn resolve_row(state: &AppState, row: &InstrumentRow) -> ApiResult<Arc<Resolved>> {
    let key = (
        row.item_id.clone(),
        row.sha256.clone(),
        row.pack_fingerprint.clone(),
    );
    if let Some(hit) = state.instruments.get(&key) {
        return Ok(hit);
    }
    let pack_id = row.pack_id.clone();
    let files = state.db.blocking(move |c| Ok(pack_files(c, &pack_id)?))?;
    let index = PackIndex::new(files);
    let text = match read_limited(&state.blobs.path(&row.sha256)) {
        Ok(bytes) => decode_text(&bytes),
        Err(e) => {
            tracing::warn!(item = %row.item_id, error = %e, "instrument blob unreadable");
            String::new()
        }
    };
    let read = |sha: &str| -> Option<Vec<u8>> {
        crate::util::is_sha256_hex(sha)
            .then(|| read_limited(&state.blobs.path(sha)).ok())
            .flatten()
    };
    let resolved = Arc::new(resolve_sfz(&row.path, &text, &index, &read));
    state.instruments.put(key, resolved.clone());
    Ok(resolved)
}

fn summary_json(row: &InstrumentRow, r: &Resolved) -> Value {
    json!({
        "itemId": row.item_id,
        "name": row.name,
        "packId": row.pack_id,
        "packName": row.pack_name,
        "family": row.family(),
        "zoneCount": r.zones.len(),
        "totalBytes": r.total_bytes(),
        "keyRange": r.key_range(),
        "velocityLayers": r.velocity_layers(),
        "license": license_label(&row.license),
        "attribution": row.attribution,
        "fingerprint": row.fingerprint(),
    })
}

/// `GET /v1/instruments` — instrument items that resolve to at least one playable zone.
pub async fn list_instruments(
    State(state): State<SharedState>,
    device: Device,
) -> ApiResult<Response> {
    let owner = device.is_owner();
    let body = tokio::task::spawn_blocking(move || -> ApiResult<Value> {
        let rows = state
            .db
            .blocking(move |c| Ok(instrument_rows(c, owner, None)?))?;
        let mut out = Vec::new();
        for row in rows.iter().filter(|r| r.is_sfz()) {
            let resolved = resolve_row(&state, row)?;
            if !resolved.zones.is_empty() {
                out.push(summary_json(row, &resolved));
            }
        }
        Ok(json!({ "instruments": out }))
    })
    .await??;
    Ok(json_response(StatusCode::OK, &body))
}

/// `GET /v1/items/{id}/instrument` — resolved SFZ zones.
pub async fn item_instrument(
    State(state): State<SharedState>,
    device: Device,
    Path(id): Path<String>,
) -> ApiResult<Response> {
    let owner = device.is_owner();
    let body = tokio::task::spawn_blocking(move || -> ApiResult<Value> {
        let row = state
            .db
            .blocking(move |c| Ok(instrument_rows(c, owner, Some(&id))?.into_iter().next()))?
            .ok_or(ApiError::NotFound("instrument"))?;
        if !row.is_sfz() {
            return Err(ApiError::Unprocessable(
                "unsupported_instrument_format",
                format!(
                    "only SFZ instruments become zones ({})",
                    extension_of(&row.path).unwrap_or_default()
                ),
                Value::Null,
            ));
        }
        let resolved = resolve_row(&state, &row)?;
        if resolved.zones.is_empty() {
            return Err(ApiError::Unprocessable(
                "no_zones",
                "the SFZ produced no playable zone in this pack".into(),
                json!({ "warnings": resolved.warnings }),
            ));
        }
        let family = row.family();
        let drums = family == "drums";
        Ok(json!({
            "itemId": row.item_id,
            "name": row.name,
            "family": family,
            "packId": row.pack_id,
            "fingerprint": row.fingerprint(),
            "zones": resolved.zones.iter().map(|z| z.to_json(drums)).collect::<Vec<_>>(),
            "warnings": resolved.warnings,
        }))
    })
    .await??;
    Ok(json_response(StatusCode::OK, &body))
}
