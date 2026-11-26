//! Bounded analysis worker pool. Jobs live in the SQLite `jobs` table (queued → running →
//! done | failed | skipped), so the pool can run in the hub process (`all`) or in a separate
//! `worker` process sharing the database. Analysis never runs on the request path.

use std::time::Duration;

use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

use crate::analysis::{analyze_file, ANALYZER};
use crate::db::next_seq;
use crate::error::ApiResult;
use crate::state::SharedState;
use crate::util::now_ms;

/// A claimed job.
#[derive(Debug, Clone)]
struct Job {
    id: String,
    kind: String,
    item_id: Option<String>,
}

/// Hook for the P1 server-side analysis of the whole Vitrola library (sound-library.md §5.7).
///
/// An implementation lists songs through OpenSubsonic (`getAlbumList2`/`search3`) with a
/// read-only service account and downloads originals to a temp file; the worker then runs the
/// same [`analyze_file`] and stores results in `vitrola_analysis` keyed by
/// `songId + fileSha256 + analyzer`. Not implemented in the MVP: the endpoint answers 501 and
/// clients upload their own results (`PUT /v1/vitrola-analysis/:songId`).
pub trait VitrolaLibrarySource: Send + Sync {
    /// Song ids changed since an opaque cursor, plus the next cursor.
    fn changed_songs(&self, since: Option<&str>) -> Result<(Vec<String>, String), String>;
    /// Downloads a song to a local path and returns it.
    fn fetch_original(&self, song_id: &str) -> Result<std::path::PathBuf, String>;
}

/// Re-queues jobs left `running` by a crashed process.
pub async fn recover_stale(state: &SharedState) -> ApiResult<usize> {
    state
        .db
        .call(|c| {
            Ok(c.execute(
                "UPDATE jobs SET status = 'queued', started_at = NULL WHERE status = 'running'",
                [],
            )?)
        })
        .await
}

/// Starts `config.analysis_workers` workers.
pub fn spawn_pool(state: &SharedState) -> Vec<tokio::task::JoinHandle<()>> {
    (0..state.config.analysis_workers)
        .map(|n| {
            let st = state.clone();
            tokio::spawn(async move { worker_loop(st, n).await })
        })
        .collect()
}

async fn claim(state: &SharedState) -> ApiResult<Option<Job>> {
    state
        .db
        .call(|c| {
            Ok(c.query_row(
                "UPDATE jobs SET status = 'running', started_at = ?1, attempts = attempts + 1
                 WHERE id = (SELECT id FROM jobs WHERE status = 'queued' ORDER BY created_at LIMIT 1)
                 RETURNING id, kind, item_id",
                [now_ms()],
                |r| {
                    Ok(Job {
                        id: r.get(0)?,
                        kind: r.get(1)?,
                        item_id: r.get(2)?,
                    })
                },
            )
            .optional()?)
        })
        .await
}

async fn worker_loop(state: SharedState, n: usize) {
    tracing::debug!(worker = n, "analysis worker started");
    loop {
        match claim(&state).await {
            Ok(Some(job)) => {
                // Cascade: let another idle worker look for more work.
                state.jobs_notify.notify_one();
                let id = job.id.clone();
                if let Err(e) = run_job(&state, job).await {
                    tracing::error!(job = %id, error = %e, "job bookkeeping failed");
                }
            }
            Ok(None) => {
                tokio::select! {
                    () = state.jobs_notify.notified() => {}
                    () = tokio::time::sleep(Duration::from_secs(1)) => {}
                }
            }
            Err(e) => {
                tracing::error!(error = %e, "claiming job failed");
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        }
    }
}

async fn finish(
    state: &SharedState,
    job_id: &str,
    status: &str,
    error: Option<String>,
) -> ApiResult<()> {
    let (job_id, status) = (job_id.to_string(), status.to_string());
    state
        .db
        .call(move |c| {
            c.execute(
                "UPDATE jobs SET status = ?2, error = ?3, finished_at = ?4 WHERE id = ?1",
                params![job_id, status, error, now_ms()],
            )?;
            Ok(())
        })
        .await
}

async fn run_job(state: &SharedState, job: Job) -> ApiResult<()> {
    match (job.kind.as_str(), job.item_id.clone()) {
        ("analyze", Some(item_id)) => analyze_item(state, &job.id, &item_id).await,
        _ => {
            finish(
                state,
                &job.id,
                "failed",
                Some(format!("unsupported job kind {}", job.kind)),
            )
            .await
        }
    }
}

async fn analyze_item(state: &SharedState, job_id: &str, item_id: &str) -> ApiResult<()> {
    let iid = item_id.to_string();
    let row: Option<(String, String)> = state
        .db
        .call(move |c| {
            Ok(
                c.query_row("SELECT sha256, type FROM items WHERE id = ?1", [iid], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })
                .optional()?,
            )
        })
        .await?;
    let Some((sha, item_type)) = row else {
        return finish(state, job_id, "failed", Some("item not found".into())).await;
    };

    if !crate::analysis::ENABLED {
        set_item_status(state, item_id, "skipped", Some("analysis disabled".into())).await?;
        return finish(
            state,
            job_id,
            "skipped",
            Some("analysis feature disabled".into()),
        )
        .await;
    }

    let path = state.blobs.path(&sha);
    let outcome = tokio::task::spawn_blocking(move || analyze_file(&path)).await?;
    match outcome {
        Ok(a) => {
            let peaks_sha = match &a.peaks {
                Some(p) => {
                    let bytes = serde_json::to_vec(p)?;
                    let blobs = state.blobs.clone();
                    Some(
                        tokio::task::spawn_blocking(move || blobs.put_bytes(&bytes))
                            .await??
                            .0,
                    )
                }
                None => None,
            };
            // A one-shot with a confident beatgrid over a couple of seconds is really a loop.
            let promote = item_type == "sample"
                && a.duration_ms.unwrap_or(0) >= 2000
                && a.bpm_confidence.unwrap_or(0.0) >= 0.6;
            let iid = item_id.to_string();
            state
                .db
                .call(move |c| {
                    let seq = next_seq(c)?;
                    c.execute(
                        "UPDATE items SET analysis_status = 'done', analysis_error = NULL,
                           duration_ms = ?2, sample_rate = ?3, bpm = ?4, bpm_confidence = ?5,
                           key_tonic = ?6, key_scale = ?7, key_camelot = ?8, key_confidence = ?9,
                           lufs = ?10, true_peak_dbtp = ?11, analyzer = ?12, peaks_sha256 = ?13,
                           type = CASE WHEN ?14 THEN 'loop' ELSE type END,
                           updated_at = ?15, seq = ?16
                         WHERE id = ?1",
                        params![
                            iid,
                            a.duration_ms,
                            a.sample_rate,
                            a.bpm,
                            a.bpm_confidence,
                            a.key_tonic,
                            a.key_scale,
                            a.key_camelot,
                            a.key_confidence,
                            a.lufs,
                            a.true_peak_dbtp,
                            ANALYZER,
                            peaks_sha,
                            promote,
                            now_ms(),
                            seq
                        ],
                    )?;
                    if promote {
                        c.execute(
                            "INSERT OR IGNORE INTO item_tags (item_id, tag) VALUES (?1, 'loop')",
                            [&iid],
                        )?;
                    }
                    Ok(())
                })
                .await?;
            finish(state, job_id, "done", None).await
        }
        Err(e) => {
            set_item_status(state, item_id, "failed", Some(e.clone())).await?;
            finish(state, job_id, "failed", Some(e)).await
        }
    }
}

async fn set_item_status(
    state: &SharedState,
    item_id: &str,
    status: &str,
    error: Option<String>,
) -> ApiResult<()> {
    let (iid, status) = (item_id.to_string(), status.to_string());
    state
        .db
        .call(move |c| {
            let seq = next_seq(c)?;
            c.execute(
                "UPDATE items SET analysis_status = ?2, analysis_error = ?3, updated_at = ?4, seq = ?5 WHERE id = ?1",
                params![iid, status, error, now_ms(), seq],
            )?;
            Ok(())
        })
        .await
}

/// Job counts by status.
pub async fn job_counts(state: &SharedState) -> ApiResult<Value> {
    state
        .db
        .call(|c| {
            let mut stmt = c.prepare("SELECT status, COUNT(*) FROM jobs GROUP BY status")?;
            let mut counts =
                json!({"queued": 0, "running": 0, "done": 0, "failed": 0, "skipped": 0});
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
            for row in rows {
                let (s, n) = row?;
                counts[s] = json!(n);
            }
            Ok(counts)
        })
        .await
}
