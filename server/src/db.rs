//! SQLite (bundled) access with embedded, ordered migrations tracked by `PRAGMA user_version`.
//!
//! One connection per process behind a mutex; every call runs on the blocking pool so the async
//! runtime never waits on disk. WAL mode lets a separate `worker` process share the database.

use std::path::Path;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use rusqlite::Connection;

use crate::error::{ApiError, ApiResult};

/// Ordered migrations; index + 1 is the schema version reached after applying it.
const MIGRATIONS: &[&str] = &[r"
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO meta (key, value) VALUES ('seq', '0');

CREATE TABLE packs (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    author TEXT,
    license TEXT NOT NULL DEFAULT 'unknown',
    attribution TEXT,
    share_with_friends INTEGER NOT NULL DEFAULT 0,
    owner_user_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE items (
    id TEXT PRIMARY KEY,
    pack_id TEXT NOT NULL REFERENCES packs(id),
    type TEXT NOT NULL,
    name TEXT NOT NULL,
    path TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    size INTEGER NOT NULL,
    container TEXT,
    analysis_status TEXT NOT NULL DEFAULT 'pending',
    analysis_error TEXT,
    duration_ms INTEGER,
    sample_rate INTEGER,
    channels INTEGER,
    bpm REAL,
    bpm_confidence REAL,
    key_tonic TEXT,
    key_scale TEXT,
    key_camelot TEXT,
    key_confidence REAL,
    lufs REAL,
    true_peak_dbtp REAL,
    analyzer TEXT,
    peaks_sha256 TEXT,
    warnings TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    UNIQUE (pack_id, path)
);
CREATE INDEX items_type ON items(type);
CREATE INDEX items_bpm ON items(bpm);
CREATE INDEX items_key ON items(key_tonic, key_scale);
CREATE INDEX items_sha ON items(sha256);
CREATE INDEX items_seq ON items(seq);

CREATE TABLE item_tags (
    item_id TEXT NOT NULL REFERENCES items(id),
    tag TEXT NOT NULL,
    PRIMARY KEY (item_id, tag)
);
CREATE INDEX item_tags_tag ON item_tags(tag);

CREATE TABLE imports (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    pack_id TEXT NOT NULL REFERENCES packs(id),
    source TEXT NOT NULL,
    status TEXT NOT NULL,
    total_files INTEGER NOT NULL DEFAULT 0,
    errors TEXT NOT NULL DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE jobs (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    item_id TEXT,
    import_id TEXT,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER
);
CREATE INDEX jobs_status ON jobs(status, created_at);
CREATE INDEX jobs_import ON jobs(import_id);

CREATE TABLE favorites (
    user_id TEXT NOT NULL,
    item_id TEXT NOT NULL REFERENCES items(id),
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, item_id)
);

CREATE TABLE collections (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX collections_user ON collections(user_id);

CREATE TABLE collection_items (
    collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
    item_id TEXT NOT NULL REFERENCES items(id),
    added_at INTEGER NOT NULL,
    PRIMARY KEY (collection_id, item_id)
);

CREATE TABLE user_docs (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    app TEXT,
    name TEXT NOT NULL,
    head_rev INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX user_docs_user ON user_docs(user_id, kind, app);

CREATE TABLE user_doc_revisions (
    doc_id TEXT NOT NULL REFERENCES user_docs(id),
    rev INTEGER NOT NULL,
    name TEXT NOT NULL,
    body TEXT NOT NULL,
    blob_refs TEXT NOT NULL DEFAULT '[]',
    device_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (doc_id, rev)
);

CREATE TABLE leases (
    doc_id TEXT PRIMARY KEY REFERENCES user_docs(id),
    device_id TEXT NOT NULL,
    device_name TEXT NOT NULL,
    expires_at INTEGER NOT NULL
);

CREATE TABLE vitrola_analysis (
    song_id TEXT NOT NULL,
    file_sha256 TEXT NOT NULL,
    analyzer_version TEXT NOT NULL,
    body TEXT NOT NULL,
    device_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    PRIMARY KEY (song_id, file_sha256, analyzer_version)
);
CREATE INDEX vitrola_analysis_seq ON vitrola_analysis(seq);
"];

/// Shared database handle.
#[derive(Clone)]
pub struct Db {
    conn: Arc<Mutex<Connection>>,
}

impl Db {
    /// Opens (creating if needed) and migrates the database at `path`.
    pub fn open(path: &Path) -> Result<Self, rusqlite::Error> {
        let mut conn = Connection::open(path)?;
        conn.busy_timeout(Duration::from_secs(10))?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        migrate(&mut conn)?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    fn lock(&self) -> MutexGuard<'_, Connection> {
        match self.conn.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    /// Runs `f` with the connection on the blocking pool.
    pub async fn call<F, T>(&self, f: F) -> ApiResult<T>
    where
        F: FnOnce(&mut Connection) -> ApiResult<T> + Send + 'static,
        T: Send + 'static,
    {
        let db = self.clone();
        tokio::task::spawn_blocking(move || {
            let mut guard = db.lock();
            f(&mut guard)
        })
        .await
        .map_err(ApiError::from)?
    }

    /// Runs `f` synchronously (only from blocking contexts).
    pub fn blocking<F, T>(&self, f: F) -> ApiResult<T>
    where
        F: FnOnce(&mut Connection) -> ApiResult<T>,
    {
        let mut guard = self.lock();
        f(&mut guard)
    }
}

fn migrate(conn: &mut Connection) -> Result<(), rusqlite::Error> {
    let current: usize = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
    for (idx, sql) in MIGRATIONS.iter().enumerate().skip(current) {
        let tx = conn.transaction()?;
        tx.execute_batch(sql)?;
        tx.pragma_update(None, "user_version", idx + 1)?;
        tx.commit()?;
    }
    Ok(())
}

/// Allocates the next value of the global change sequence (used by `/v1/changes` cursors).
pub fn next_seq(conn: &Connection) -> rusqlite::Result<i64> {
    conn.query_row(
        "UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'seq' RETURNING CAST(value AS INTEGER)",
        [],
        |r| r.get(0),
    )
}
