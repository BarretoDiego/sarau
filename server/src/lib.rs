//! Sarau homelab server — the **Acervo**: central sound library, creative user area and Vitrola
//! analysis cache of the SelfStream Hub (`docs/creative/sound-library.md`).
//!
//! Listeners (loopback only, exposed by `tailscale serve` or Caddy):
//! hub `4560` (→ 8560), worker `4561` (→ 8561), admin `4562` (→ 8562).

#![deny(unsafe_code)]

pub mod analysis;
pub mod app;
pub mod auth;
pub mod blobs;
pub mod catalog;
pub mod config;
pub mod db;
pub mod demo;
pub mod drums;
pub mod error;
pub mod http;
pub mod ingest;
pub mod instruments;
pub mod manifest;
pub mod routes;
pub mod search;
pub mod sfz;
pub mod state;
pub mod synth;
pub mod util;
pub mod worker;
