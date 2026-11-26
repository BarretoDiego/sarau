//! `DEMO_MODE=1`: seeds a tiny synthetic, rights-free kit generated at startup (no downloads).

use crate::catalog::{classify, ensure_pack, upsert_item, NewItem, PackMeta};
use crate::error::ApiResult;
use crate::state::SharedState;
use crate::synth::{click_loop, hat, kick, snare, wav_mono_16, SAMPLE_RATE};

/// Name of the seeded pack.
pub const DEMO_PACK: &str = "Sarau Demo Kit";

/// Seeds the demo pack once (idempotent). Returns the number of items written.
pub async fn seed(state: &SharedState) -> ApiResult<usize> {
    let sounds: Vec<(&str, Vec<f32>)> = vec![
        ("Drums/kick.wav", kick()),
        ("Drums/snare.wav", snare()),
        ("Drums/hat.wav", hat()),
        ("Loops/click_loop_120bpm.wav", click_loop(120.0, 4)),
    ];
    let blobs = state.blobs.clone();
    let stored = tokio::task::spawn_blocking(move || {
        sounds
            .into_iter()
            .map(|(path, s)| {
                blobs
                    .put_bytes(&wav_mono_16(&s, SAMPLE_RATE))
                    .map(|(sha, size)| (path, sha, size))
            })
            .collect::<std::io::Result<Vec<_>>>()
    })
    .await??;
    let n = state
        .db
        .call(move |c| {
            let exists: bool = c.query_row(
                "SELECT EXISTS(SELECT 1 FROM packs WHERE slug = 'sarau-demo-kit')",
                [],
                |r| r.get(0),
            )?;
            if exists {
                return Ok(0);
            }
            let tx = c.transaction()?;
            let pack = ensure_pack(
                &tx,
                &PackMeta {
                    name: DEMO_PACK.into(),
                    author: Some("Sarau (procedural)".into()),
                    license: "cc0".into(),
                    attribution: None,
                    share_with_friends: true,
                },
                "owner",
            )?;
            let mut n = 0;
            for (path, sha, size) in &stored {
                let Some(class) = classify(path) else {
                    continue;
                };
                upsert_item(
                    &tx,
                    &pack,
                    &NewItem {
                        path: (*path).to_string(),
                        sha256: sha.clone(),
                        size: *size,
                        class,
                        tags: vec!["demo".into()],
                    },
                    None,
                )?;
                n += 1;
            }
            tx.commit()?;
            Ok(n)
        })
        .await?;
    state.jobs_notify.notify_one();
    Ok(n)
}
