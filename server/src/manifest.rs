//! `/.well-known/suite-service.json` for Sarau and the capability map of the Acervo.

use selfstream_kit::discovery::{
    build_service_manifest, validate_service_manifest, BuildManifestInput, ServiceLinks,
    ServiceManifest,
};
use serde_json::{Map, Value};

/// Canonical app slug.
pub const APP_SLUG: &str = "sarau";
/// Display name.
pub const DISPLAY_NAME: &str = "Sarau";
/// Pairing URI scheme (`sarau://pair`).
pub const PAIR_SCHEME: &str = "sarau://pair";
/// Server version.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Capability flags of this build. `true` entries are advertised in the manifest.
pub fn capability_flags() -> Vec<(&'static str, bool)> {
    vec![
        ("acervo.catalog", true),
        ("acervo.blobs", true),
        ("acervo.import", true),
        ("acervo.favorites-sync", true),
        ("acervo.user-area", true),
        ("acervo.vitrola-analysis", true),
        ("acervo.audio-analysis", cfg!(feature = "analysis")),
        // P1: server-side analysis of the whole Vitrola library (worker hook only).
        ("acervo.vitrola-library-scan", false),
        // P2: Opus previews and `.ssinst` instrument normalization.
        ("acervo.previews-opus", false),
        ("acervo.instrument-normalize", false),
        ("acervo.stems", false),
    ]
}

/// Capability map `{name: bool}` served by `GET /v1/capabilities`.
pub fn capability_map() -> Value {
    let mut map = Map::new();
    for (name, on) in capability_flags() {
        map.insert(name.to_string(), Value::Bool(on));
    }
    Value::Object(map)
}

/// Advertised (available) capabilities.
pub fn available_capabilities() -> Vec<String> {
    capability_flags()
        .into_iter()
        .filter(|(_, on)| *on)
        .map(|(n, _)| n.to_string())
        .collect()
}

/// The public Sarau manifest, built and validated by the kit (no secrets, hosts or tokens).
pub fn sarau_manifest() -> Result<ServiceManifest, String> {
    let mut manifest = build_service_manifest(BuildManifestInput {
        app: APP_SLUG.to_string(),
        display_name: DISPLAY_NAME.to_string(),
        version: VERSION.to_string(),
        scheme: Some(PAIR_SCHEME.to_string()),
        capabilities: available_capabilities(),
        ..Default::default()
    })?;
    manifest.links = Some(ServiceLinks {
        repository: Some("https://github.com/BarretoDiego/sarau".to_string()),
        ..Default::default()
    });
    validate(&manifest).map_err(|e| e.join("; "))?;
    Ok(manifest)
}

/// Strict validation with the kit validator (includes the secret-leak scan).
pub fn validate(manifest: &ServiceManifest) -> Result<(), Vec<String>> {
    let value = serde_json::to_value(manifest).map_err(|e| vec![e.to_string()])?;
    let result = validate_service_manifest(&value);
    if result.valid {
        Ok(())
    } else {
        Err(result.errors)
    }
}
