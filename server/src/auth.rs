//! Device authentication: `Authorization: Bearer <64-hex token>` checked against the kit's pairing
//! store (which keeps only SHA-256 hashes; revoked devices fail immediately).

use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use selfstream_kit::pairing::DeviceRole;
use selfstream_kit::server::extract_bearer;

use crate::error::ApiError;
use crate::state::SharedState;

/// Authenticated device making the request.
#[derive(Debug, Clone)]
pub struct Device {
    /// Device id (16 hex).
    pub id: String,
    /// Device name given at pairing time.
    pub name: String,
    /// Owner or friend.
    pub role: DeviceRole,
    /// User the device belongs to. Favorites, collections and the user area are per user, so
    /// they sync across that user's devices.
    pub user_id: String,
}

impl Device {
    /// Whether the device has the owner role.
    pub fn is_owner(&self) -> bool {
        self.role == DeviceRole::Owner
    }

    /// Fails unless the device may write (`acervo:write`): friends are read-only in the MVP.
    pub fn require_write(&self) -> Result<(), ApiError> {
        if self.is_owner() {
            Ok(())
        } else {
            Err(ApiError::Forbidden(
                "Friend devices have read-only access.".to_string(),
            ))
        }
    }

    /// Fails unless the device is an owner (imports, admin jobs).
    pub fn require_owner(&self) -> Result<(), ApiError> {
        self.require_write()
    }

    /// Role as wire string.
    pub fn role_str(&self) -> &'static str {
        match self.role {
            DeviceRole::Owner => "owner",
            DeviceRole::Friend => "friend",
        }
    }
}

impl FromRequestParts<SharedState> for Device {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &SharedState,
    ) -> Result<Self, Self::Rejection> {
        let token = extract_bearer(&parts.headers).ok_or(ApiError::Unauthorized)?;
        let dev = state
            .pairing
            .authenticate_token(&token)
            .ok_or(ApiError::Unauthorized)?;
        // Owners approved without an explicit user share the homelab owner's user area;
        // friends without a user id get a per-device user.
        let user_id = dev
            .user
            .as_ref()
            .and_then(|u| u.id.clone())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| match dev.role {
                DeviceRole::Owner => "owner".to_string(),
                DeviceRole::Friend => format!("device:{}", dev.id),
            });
        Ok(Self {
            id: dev.id,
            name: dev.name,
            role: dev.role,
            user_id,
        })
    }
}
