//! Parses an `.sfz` and prints its zones, optionally resolving samples against a pack listing.
//!
//! ```text
//! cargo run --example sfz_probe -- <file.sfz> [<pack.json> <sfz path inside the pack>] [--zones] [--drums]
//! ```
//! `pack.json` is `[[path, sha256, size, type], …]` (e.g. from `GET /v1/packs/{id}/manifest`).
//! Without it, every sample is assumed present next to the SFZ (pure parser check).

use std::time::Instant;

use sarau_server::instruments::{decode_text, resolve_sfz, PackFile, PackIndex};
use sarau_server::sfz;

fn main() -> Result<(), String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let show_zones = args.iter().any(|a| a == "--zones");
    let drums = args.iter().any(|a| a == "--drums");
    let pos: Vec<&String> = args.iter().filter(|a| !a.starts_with("--")).collect();
    let Some(sfz_file) = pos.first() else {
        return Err(
            "usage: sfz_probe <file.sfz> [<pack.json> <sfz path in pack>] [--zones]".into(),
        );
    };
    let text = decode_text(&std::fs::read(sfz_file).map_err(|e| e.to_string())?);

    let started = Instant::now();
    let parsed = sfz::parse(&text, &mut |_| None);
    let parse_time = started.elapsed();
    println!(
        "parsed: {} regions in {:.2} ms",
        parsed.regions.len(),
        parse_time.as_secs_f64() * 1e3
    );

    let (index, sfz_path) = match (pos.get(1), pos.get(2)) {
        (Some(pack), Some(path)) => {
            let raw = std::fs::read_to_string(pack).map_err(|e| e.to_string())?;
            let rows: Vec<(String, String, u64, String)> =
                serde_json::from_str(&raw).map_err(|e| e.to_string())?;
            let files = rows
                .into_iter()
                .enumerate()
                .map(|(i, (path, sha256, size, item_type))| PackFile {
                    item_id: format!("itm{i}"),
                    container: sarau_server::util::extension_of(&path),
                    path,
                    sha256,
                    size,
                    item_type,
                })
                .collect();
            (PackIndex::new(files), (*path).clone())
        }
        _ => {
            // Every referenced sample "exists" next to the SFZ.
            let files = parsed
                .regions
                .iter()
                .filter_map(|r| sfz::join_in_pack("", &r.sample))
                .enumerate()
                .map(|(i, path)| PackFile {
                    item_id: format!("itm{i}"),
                    sha256: format!("{i:064x}"),
                    size: 0,
                    container: sarau_server::util::extension_of(&path),
                    path,
                    item_type: "sample".into(),
                })
                .collect();
            (PackIndex::new(files), "probe.sfz".to_string())
        }
    };

    let started = Instant::now();
    let r = resolve_sfz(&sfz_path, &text, &index, &|_| None);
    let resolve_time = started.elapsed();
    println!(
        "resolved in {:.2} ms: zones={} samples {}/{} ({:.1}%) keyRange={:?} velocityLayers={} totalBytes={}",
        resolve_time.as_secs_f64() * 1e3,
        r.zones.len(),
        r.samples_resolved,
        r.samples_referenced,
        if r.samples_referenced == 0 {
            0.0
        } else {
            100.0 * r.samples_resolved as f64 / r.samples_referenced as f64
        },
        r.key_range(),
        r.velocity_layers(),
        r.total_bytes(),
    );
    let mut keys: Vec<u8> = r.zones.iter().flat_map(|z| [z.lokey, z.hikey]).collect();
    keys.sort_unstable();
    keys.dedup();
    let rr = r.zones.iter().filter(|z| z.seq_length > 1).count();
    let rand = r
        .zones
        .iter()
        .filter(|z| z.rand_lo > 0.0 || z.rand_hi < 1.0)
        .count();
    let looped: Vec<_> = r
        .zones
        .iter()
        .filter(|z| z.loop_start.is_some() || z.loop_mode != "no_loop")
        .collect();
    println!(
        "distinct key bounds: {keys:?}; round-robin zones: seq={rr} rand={rand}; looped zones: {} (with loop points: {})",
        looped.len(),
        looped.iter().filter(|z| z.loop_start.is_some() && z.loop_end.is_some()).count()
    );
    let mut modes = std::collections::BTreeMap::new();
    for z in &r.zones {
        *modes.entry(z.loop_mode).or_insert(0usize) += 1;
    }
    println!("loopMode: {modes:?}");
    if drums {
        let mut by_piece = std::collections::BTreeMap::new();
        for z in &r.zones {
            let e = by_piece
                .entry(z.piece)
                .or_insert((0usize, std::collections::BTreeSet::new()));
            e.0 += 1;
            e.1.insert(z.lokey);
        }
        for p in sarau_server::drums::PIECES {
            let (n, keys) = by_piece.get(p).cloned().unwrap_or_default();
            println!("piece {p:<10} zones={n:<4} keys={keys:?}");
        }
    }
    for w in &r.warnings {
        println!("warning: {w}");
    }
    if show_zones {
        for z in &r.zones {
            println!("{}", z.to_json(drums));
        }
    }
    Ok(())
}
