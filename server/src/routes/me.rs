//! Favorites and collections per user (§5.3), synced across that user's devices.

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::Response;
use axum::Json;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::auth::Device;
use crate::catalog::visibility_clause;
use crate::error::{json_response, ApiError, ApiResult};
use crate::state::SharedState;
use crate::util::{iso, new_id, now_ms};

fn ensure_visible_item(c: &Connection, item_id: &str, owner: bool) -> ApiResult<()> {
    let ok: bool = c.query_row(
        &format!(
            "SELECT EXISTS(SELECT 1 FROM items i JOIN packs p ON p.id = i.pack_id WHERE i.id = ?1 AND i.deleted = 0 AND {})",
            visibility_clause(owner)
        ),
        [item_id],
        |r| r.get(0),
    )?;
    if ok {
        Ok(())
    } else {
        Err(ApiError::NotFound("item"))
    }
}

/// `GET /v1/me` — who am I (device + capabilities).
pub async fn me(device: Device) -> ApiResult<Response> {
    Ok(json_response(
        StatusCode::OK,
        &json!({
            "deviceId": device.id,
            "deviceName": device.name,
            "role": device.role_str(),
            "userId": device.user_id,
            "capabilities": crate::manifest::capability_map(),
        }),
    ))
}

/// `GET /v1/me/favorites`
pub async fn list_favorites(
    State(state): State<SharedState>,
    device: Device,
) -> ApiResult<Response> {
    let user = device.user_id.clone();
    let favs = state
        .db
        .call(move |c| {
            let mut stmt = c.prepare(
                "SELECT item_id, created_at FROM favorites WHERE user_id = ?1 ORDER BY created_at DESC",
            )?;
            let rows = stmt
                .query_map([user], |r| {
                    Ok(json!({"itemId": r.get::<_, String>(0)?, "createdAt": iso(r.get(1)?)}))
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(rows)
        })
        .await?;
    Ok(json_response(StatusCode::OK, &json!({ "favorites": favs })))
}

/// `PUT /v1/me/favorites/:itemId` (idempotent)
pub async fn put_favorite(
    State(state): State<SharedState>,
    device: Device,
    Path(item_id): Path<String>,
) -> ApiResult<Response> {
    device.require_write()?;
    let (user, owner) = (device.user_id.clone(), device.is_owner());
    state
        .db
        .call(move |c| {
            ensure_visible_item(c, &item_id, owner)?;
            c.execute(
                "INSERT OR IGNORE INTO favorites (user_id, item_id, created_at) VALUES (?1, ?2, ?3)",
                params![user, item_id, now_ms()],
            )?;
            Ok(())
        })
        .await?;
    Ok(json_response(StatusCode::OK, &json!({ "ok": true })))
}

/// `DELETE /v1/me/favorites/:itemId` (idempotent)
pub async fn delete_favorite(
    State(state): State<SharedState>,
    device: Device,
    Path(item_id): Path<String>,
) -> ApiResult<Response> {
    device.require_write()?;
    let user = device.user_id.clone();
    state
        .db
        .call(move |c| {
            c.execute(
                "DELETE FROM favorites WHERE user_id = ?1 AND item_id = ?2",
                params![user, item_id],
            )?;
            Ok(())
        })
        .await?;
    Ok(json_response(StatusCode::OK, &json!({ "ok": true })))
}

fn collection_json(c: &Connection, id: &str, user: &str, with_items: bool) -> ApiResult<Value> {
    let mut col = c
        .query_row(
            "SELECT id, name, created_at, updated_at,
               (SELECT COUNT(*) FROM collection_items ci WHERE ci.collection_id = collections.id)
             FROM collections WHERE id = ?1 AND user_id = ?2",
            params![id, user],
            |r| {
                Ok(json!({
                    "id": r.get::<_, String>(0)?,
                    "name": r.get::<_, String>(1)?,
                    "createdAt": iso(r.get(2)?),
                    "updatedAt": iso(r.get(3)?),
                    "itemCount": r.get::<_, i64>(4)?,
                }))
            },
        )
        .optional()?
        .ok_or(ApiError::NotFound("collection"))?;
    if with_items {
        let mut stmt = c.prepare(
            "SELECT item_id, added_at FROM collection_items WHERE collection_id = ?1 ORDER BY added_at",
        )?;
        let items = stmt
            .query_map([id], |r| {
                Ok(json!({"itemId": r.get::<_, String>(0)?, "addedAt": iso(r.get(1)?)}))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        col["items"] = Value::Array(items);
    }
    Ok(col)
}

/// `GET /v1/me/collections`
pub async fn list_collections(
    State(state): State<SharedState>,
    device: Device,
) -> ApiResult<Response> {
    let user = device.user_id.clone();
    let cols = state
        .db
        .call(move |c| {
            let ids: Vec<String> = c
                .prepare(
                    "SELECT id FROM collections WHERE user_id = ?1 ORDER BY name COLLATE NOCASE",
                )?
                .query_map([&user], |r| r.get(0))?
                .collect::<Result<_, _>>()?;
            ids.iter()
                .map(|id| collection_json(c, id, &user, false))
                .collect::<ApiResult<Vec<_>>>()
        })
        .await?;
    Ok(json_response(
        StatusCode::OK,
        &json!({ "collections": cols }),
    ))
}

/// Body of collection create/rename.
#[derive(Debug, Deserialize)]
pub struct CollectionBody {
    name: String,
}

fn valid_name(name: &str) -> ApiResult<String> {
    let n = name.trim();
    if n.is_empty() || n.chars().count() > 200 {
        return Err(ApiError::BadRequest(
            "invalid_name",
            "name must be 1..200 chars".into(),
        ));
    }
    Ok(n.to_string())
}

/// `POST /v1/me/collections`
pub async fn create_collection(
    State(state): State<SharedState>,
    device: Device,
    Json(body): Json<CollectionBody>,
) -> ApiResult<Response> {
    device.require_write()?;
    let name = valid_name(&body.name)?;
    let user = device.user_id.clone();
    let col = state
        .db
        .call(move |c| {
            let id = new_id("col");
            let now = now_ms();
            c.execute(
                "INSERT INTO collections (id, user_id, name, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)",
                params![id, user, name, now],
            )?;
            collection_json(c, &id, &user, true)
        })
        .await?;
    Ok(json_response(StatusCode::CREATED, &col))
}

/// `GET /v1/me/collections/:id`
pub async fn get_collection(
    State(state): State<SharedState>,
    device: Device,
    Path(id): Path<String>,
) -> ApiResult<Response> {
    let user = device.user_id.clone();
    let col = state
        .db
        .call(move |c| collection_json(c, &id, &user, true))
        .await?;
    Ok(json_response(StatusCode::OK, &col))
}

/// `PATCH /v1/me/collections/:id`
pub async fn rename_collection(
    State(state): State<SharedState>,
    device: Device,
    Path(id): Path<String>,
    Json(body): Json<CollectionBody>,
) -> ApiResult<Response> {
    device.require_write()?;
    let name = valid_name(&body.name)?;
    let user = device.user_id.clone();
    let col = state
        .db
        .call(move |c| {
            let n = c.execute(
                "UPDATE collections SET name = ?3, updated_at = ?4 WHERE id = ?1 AND user_id = ?2",
                params![id, user, name, now_ms()],
            )?;
            if n == 0 {
                return Err(ApiError::NotFound("collection"));
            }
            collection_json(c, &id, &user, true)
        })
        .await?;
    Ok(json_response(StatusCode::OK, &col))
}

/// `DELETE /v1/me/collections/:id`
pub async fn delete_collection(
    State(state): State<SharedState>,
    device: Device,
    Path(id): Path<String>,
) -> ApiResult<Response> {
    device.require_write()?;
    let user = device.user_id.clone();
    state
        .db
        .call(move |c| {
            let tx = c.transaction()?;
            let owned: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM collections WHERE id = ?1 AND user_id = ?2)",
                params![id, user],
                |r| r.get(0),
            )?;
            if owned {
                tx.execute(
                    "DELETE FROM collection_items WHERE collection_id = ?1",
                    [&id],
                )?;
                tx.execute("DELETE FROM collections WHERE id = ?1", [&id])?;
            }
            tx.commit()?;
            Ok(())
        })
        .await?;
    Ok(json_response(StatusCode::OK, &json!({ "ok": true })))
}

async fn touch_collection_item(
    state: &SharedState,
    device: &Device,
    id: String,
    item_id: String,
    add: bool,
) -> ApiResult<Value> {
    device.require_write()?;
    let (user, owner) = (device.user_id.clone(), device.is_owner());
    state
        .db
        .call(move |c| {
            collection_json(c, &id, &user, false)?;
            if add {
                ensure_visible_item(c, &item_id, owner)?;
                c.execute(
                    "INSERT OR IGNORE INTO collection_items (collection_id, item_id, added_at) VALUES (?1, ?2, ?3)",
                    params![id, item_id, now_ms()],
                )?;
            } else {
                c.execute(
                    "DELETE FROM collection_items WHERE collection_id = ?1 AND item_id = ?2",
                    params![id, item_id],
                )?;
            }
            c.execute(
                "UPDATE collections SET updated_at = ?2 WHERE id = ?1",
                params![id, now_ms()],
            )?;
            collection_json(c, &id, &user, true)
        })
        .await
}

/// `PUT /v1/me/collections/:id/items/:itemId`
pub async fn add_collection_item(
    State(state): State<SharedState>,
    device: Device,
    Path((id, item_id)): Path<(String, String)>,
) -> ApiResult<Response> {
    let col = touch_collection_item(&state, &device, id, item_id, true).await?;
    Ok(json_response(StatusCode::OK, &col))
}

/// `DELETE /v1/me/collections/:id/items/:itemId`
pub async fn remove_collection_item(
    State(state): State<SharedState>,
    device: Device,
    Path((id, item_id)): Path<(String, String)>,
) -> ApiResult<Response> {
    let col = touch_collection_item(&state, &device, id, item_id, false).await?;
    Ok(json_response(StatusCode::OK, &col))
}
