//! Shared application state.

use std::path::PathBuf;
use std::sync::Arc;

use selfstream_kit::pairing::{PairingServer, PairingServerOptions};
use tokio::sync::Notify;

use crate::blobs::BlobStore;
use crate::config::Config;
use crate::db::Db;
use crate::instruments::InstrumentCache;

/// State shared by every listener of one process.
pub struct AppState {
    /// Configuration.
    pub config: Config,
    /// SQLite catalog / user area / caches.
    pub db: Db,
    /// Content-addressed blobs.
    pub blobs: BlobStore,
    /// Pairing v2 server (device tokens persisted only as SHA-256 hashes).
    pub pairing: Arc<PairingServer>,
    /// Wakes the analysis pool when a job is queued in this process.
    pub jobs_notify: Arc<Notify>,
    /// Resolved SFZ instruments, keyed by item, SFZ hash and pack fingerprint.
    pub instruments: InstrumentCache,
}

/// Shared handle.
pub type SharedState = Arc<AppState>;

impl AppState {
    /// Opens data directories, database and pairing store under `config.data_dir`.
    pub fn open(config: Config) -> Result<SharedState, String> {
        let data = config.data_dir.clone();
        std::fs::create_dir_all(&data)
            .map_err(|e| format!("create data dir {}: {e}", data.display()))?;
        for sub in ["inbox", "tmp"] {
            std::fs::create_dir_all(data.join(sub)).map_err(|e| e.to_string())?;
        }
        let blobs = BlobStore::open(&data).map_err(|e| format!("open blob store: {e}"))?;
        let db = Db::open(&data.join("sarau.sqlite")).map_err(|e| format!("open database: {e}"))?;
        let pairing = PairingServer::new(PairingServerOptions {
            devices_file: Some(data.join("devices.json")),
            ..Default::default()
        })?;
        Ok(Arc::new(Self {
            config,
            db,
            blobs,
            pairing: Arc::new(pairing),
            jobs_notify: Arc::new(Notify::new()),
            instruments: InstrumentCache::default(),
        }))
    }

    /// `<data>/inbox` (drop folders or zips here and run the admin inbox import).
    pub fn inbox_dir(&self) -> PathBuf {
        self.config.data_dir.join("inbox")
    }
}
