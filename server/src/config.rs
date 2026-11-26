//! Configuration from environment variables. No tailnet host is ever hardcoded: public URLs come
//! from `SARAU_PUBLIC_URLS` or from `tailscale status --json` (`MagicDNSSuffix` via the suite kit).

use std::net::IpAddr;
use std::path::PathBuf;

/// Which listeners/background services this process runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    /// Hub API (4560) + worker pool & status (4561) + admin (4562) in one process (default).
    All,
    /// Client-facing API only; analysis jobs are queued in SQLite for a separate `worker` process.
    Hub,
    /// Analysis worker pool + worker status listener only.
    Worker,
    /// Loopback admin listener only (pairing approval, inbox import, stats).
    Admin,
}

impl Role {
    /// Parses a role name.
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "all" => Some(Self::All),
            "hub" => Some(Self::Hub),
            "worker" => Some(Self::Worker),
            "admin" => Some(Self::Admin),
            _ => None,
        }
    }

    /// Whether this role serves the hub API.
    pub fn runs_hub(self) -> bool {
        matches!(self, Self::All | Self::Hub)
    }

    /// Whether this role runs the analysis pool.
    pub fn runs_worker(self) -> bool {
        matches!(self, Self::All | Self::Worker)
    }

    /// Whether this role serves the admin listener.
    pub fn runs_admin(self) -> bool {
        matches!(self, Self::All | Self::Admin)
    }
}

/// Runtime configuration.
#[derive(Debug, Clone)]
pub struct Config {
    /// `<SUITE_DATA_ROOT>/sarau` (or `SARAU_DATA_DIR`).
    pub data_dir: PathBuf,
    /// Bind address (default `127.0.0.1`; loopback only, exposed by `tailscale serve`/Caddy).
    pub bind: IpAddr,
    /// Local hub port (default 4560).
    pub port_hub: u16,
    /// Local worker port (default 4561).
    pub port_worker: u16,
    /// Local admin port (default 4562).
    pub port_admin: u16,
    /// Public HTTPS hub port on the mesh (default 8560), used to build QR URLs.
    pub public_port_hub: u16,
    /// Explicit public URLs for the pairing QR (comma separated), overriding mesh detection.
    pub public_urls: Vec<String>,
    /// Optional `tailscale` binary path.
    pub tailscale_bin: Option<String>,
    /// Human-readable server name shown on clients.
    pub server_name: String,
    /// Max upload size in bytes (imports and blob PUTs).
    pub max_upload_bytes: u64,
    /// Max total uncompressed bytes extracted from one zip pack.
    pub max_extract_bytes: u64,
    /// Max number of entries in one zip pack.
    pub max_zip_entries: usize,
    /// Number of concurrent analysis jobs.
    pub analysis_workers: usize,
    /// Edit lease validity in seconds.
    pub lease_ttl_secs: i64,
    /// Seeds the synthetic demo kit.
    pub demo_mode: bool,
}

fn env_str(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn env_parse<T: std::str::FromStr>(key: &str, default: T) -> Result<T, String> {
    match env_str(key) {
        None => Ok(default),
        Some(v) => v
            .parse()
            .map_err(|_| format!("invalid value for {key}: {v:?}")),
    }
}

fn env_bool(key: &str) -> bool {
    matches!(
        env_str(key).as_deref(),
        Some("1" | "true" | "yes" | "on" | "TRUE" | "True")
    )
}

impl Config {
    /// Reads configuration from the process environment.
    pub fn from_env() -> Result<Self, String> {
        let data_dir = match (env_str("SARAU_DATA_DIR"), env_str("SUITE_DATA_ROOT")) {
            (Some(dir), _) => PathBuf::from(dir),
            (None, Some(root)) => PathBuf::from(root).join("sarau"),
            (None, None) => PathBuf::from("./data/sarau"),
        };
        let cpus = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(2);
        let max_upload_mb: u64 = env_parse("SARAU_MAX_UPLOAD_MB", 1024)?;
        let max_extract_mb: u64 = env_parse("SARAU_MAX_EXTRACT_MB", 8192)?;
        Ok(Self {
            data_dir,
            bind: env_parse("SARAU_BIND", IpAddr::from([127, 0, 0, 1]))?,
            port_hub: env_parse("SARAU_PORT_HUB", 4560)?,
            port_worker: env_parse("SARAU_PORT_WORKER", 4561)?,
            port_admin: env_parse("SARAU_PORT_ADMIN", 4562)?,
            public_port_hub: env_parse("SARAU_PUBLIC_PORT_HUB", 8560)?,
            public_urls: env_str("SARAU_PUBLIC_URLS")
                .map(|v| {
                    v.split(',')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToOwned::to_owned)
                        .collect()
                })
                .unwrap_or_default(),
            tailscale_bin: env_str("SARAU_TAILSCALE_BIN"),
            server_name: env_str("SARAU_SERVER_NAME").unwrap_or_else(|| "Sarau".to_string()),
            max_upload_bytes: max_upload_mb.saturating_mul(1024 * 1024),
            max_extract_bytes: max_extract_mb.saturating_mul(1024 * 1024),
            max_zip_entries: env_parse("SARAU_MAX_ZIP_ENTRIES", 50_000)?,
            analysis_workers: env_parse("SARAU_ANALYSIS_WORKERS", (cpus / 2).max(1))?.max(1),
            lease_ttl_secs: env_parse("SARAU_LEASE_TTL_SECS", 120)?,
            demo_mode: env_bool("DEMO_MODE"),
        })
    }

    /// Configuration rooted at `data_dir` with defaults (used by tests).
    pub fn for_data_dir(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            data_dir: data_dir.into(),
            bind: IpAddr::from([127, 0, 0, 1]),
            port_hub: 4560,
            port_worker: 4561,
            port_admin: 4562,
            public_port_hub: 8560,
            public_urls: Vec::new(),
            tailscale_bin: None,
            server_name: "Sarau".to_string(),
            max_upload_bytes: 64 * 1024 * 1024,
            max_extract_bytes: 256 * 1024 * 1024,
            max_zip_entries: 10_000,
            analysis_workers: 1,
            lease_ttl_secs: 120,
            demo_mode: false,
        }
    }
}
