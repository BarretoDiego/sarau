//! `sarau-server [all|hub|worker|admin]` — see README.md.

use std::net::SocketAddr;

use axum::Router;
use sarau_server::app::{admin_router, hub_router, public_urls, worker_router};
use sarau_server::config::{Config, Role};
use sarau_server::state::AppState;
use sarau_server::{demo, worker};
use tracing_subscriber::EnvFilter;

const USAGE: &str = "usage: sarau-server [all|hub|worker|admin]   (default: all)
  all     hub 4560 + analysis worker pool & status 4561 + admin 4562 in one process
  hub     client API only; jobs are queued in SQLite for a separate `worker` process
  worker  analysis pool + status listener
  admin   admin listener only (inbox import, stats, failed jobs)
Configuration via environment, see README.md.";

async fn serve(name: &'static str, addr: SocketAddr, router: Router) -> Result<(), String> {
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|e| format!("bind {name} on {addr}: {e}"))?;
    tracing::info!(listener = name, %addr, "listening");
    axum::serve(
        listener,
        router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(async {
        let _ = tokio::signal::ctrl_c().await;
    })
    .await
    .map_err(|e| format!("{name}: {e}"))
}

async fn run() -> Result<(), String> {
    let arg = std::env::args().nth(1).unwrap_or_else(|| "all".into());
    if arg == "-h" || arg == "--help" {
        println!("{USAGE}");
        return Ok(());
    }
    let role = Role::parse(&arg).ok_or_else(|| format!("unknown role {arg:?}\n{USAGE}"))?;
    let config = Config::from_env()?;
    if !config.bind.is_loopback() {
        tracing::warn!(bind = %config.bind, "SARAU_BIND is not loopback; expose only behind tailscale serve/Caddy");
    }
    let state = AppState::open(config)?;
    tracing::info!(data = %state.config.data_dir.display(), ?role, analysis = sarau_server::analysis::ENABLED, "sarau-server starting");

    if state.config.demo_mode && role.runs_hub() {
        let n = demo::seed(&state).await.map_err(|e| e.to_string())?;
        tracing::info!(items = n, "DEMO_MODE seed");
    }
    if role.runs_worker() {
        let n = worker::recover_stale(&state)
            .await
            .map_err(|e| e.to_string())?;
        if n > 0 {
            tracing::warn!(jobs = n, "re-queued jobs left running");
        }
        worker::spawn_pool(&state);
    }

    let urls = public_urls(&state).await;
    if urls.is_empty() {
        tracing::warn!(
            "no public URL (set SARAU_PUBLIC_URLS or run tailscale): pairing QR will omit url="
        );
    }
    let bind = state.config.bind;
    let mut tasks = Vec::new();
    if role.runs_hub() {
        let r = hub_router(&state, urls.clone())?;
        tasks.push(tokio::spawn(serve(
            "hub",
            SocketAddr::new(bind, state.config.port_hub),
            r,
        )));
    }
    if role.runs_worker() {
        let r = worker_router(&state);
        tasks.push(tokio::spawn(serve(
            "worker",
            SocketAddr::new(bind, state.config.port_worker),
            r,
        )));
    }
    if role.runs_admin() {
        let r = admin_router(&state, urls)?;
        tasks.push(tokio::spawn(serve(
            "admin",
            SocketAddr::new(bind, state.config.port_admin),
            r,
        )));
    }
    for t in tasks {
        t.await.map_err(|e| e.to_string())??;
    }
    Ok(())
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_env("SARAU_LOG").unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();
    if let Err(e) = run().await {
        eprintln!("sarau-server: {e}");
        std::process::exit(1);
    }
}
