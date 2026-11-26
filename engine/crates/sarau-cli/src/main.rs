//! `sarau`: bench and dev tool for the Sarau engine.
//!
//! ```text
//! sarau devices
//! sarau analyze <file>...
//! sarau play <fileA> [fileB] [--secs N]          # live, through the default output
//! sarau mix <fileA> <fileB> -o out.wav [--bars N] # offline: SYNC B to A and crossfade
//! ```

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use ssa_analysis::{TrackAnalysis, analyze_track};
use ssa_core::{BeatInfo, Command, Engine, EngineConfig, EngineHandle, create_engine};
use ssa_dsp::AudioBuffer;
use ssa_io::{AudioRenderer, CueRouting, OutputBlock, OutputConfig, start_output};

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("devices") => devices(),
        Some("analyze") => analyze(&args[1..]),
        Some("play") => play(&args[1..]),
        Some("mix") => mix(&args[1..]),
        _ => {
            eprintln!(
                "usage: sarau devices | analyze <file>... | play <a> [b] [--secs N] | mix <a> <b> -o out.wav [--bars N]"
            );
            Ok(())
        }
    }
}

fn devices() -> Result<()> {
    for d in ssa_io::list_output_devices()? {
        println!("{d}");
    }
    Ok(())
}

fn load(path: &Path) -> Result<(Arc<AudioBuffer>, TrackAnalysis)> {
    let t = Instant::now();
    let audio =
        ssa_media::decode_file(path).with_context(|| format!("decoding {}", path.display()))?;
    let decoded = t.elapsed();
    let t = Instant::now();
    let analysis = analyze_track(&audio);
    eprintln!(
        "{}: decoded in {:.0} ms, analysed in {:.0} ms",
        path.display(),
        decoded.as_secs_f64() * 1e3,
        t.elapsed().as_secs_f64() * 1e3
    );
    Ok((Arc::new(audio), analysis))
}

fn beat_info(a: &TrackAnalysis) -> Option<BeatInfo> {
    a.beatgrid.as_ref().map(|g| BeatInfo {
        bpm: g.bpm,
        first_beat_secs: g.first_beat_secs,
    })
}

fn analyze(files: &[String]) -> Result<()> {
    if files.is_empty() {
        bail!("analyze needs at least one file");
    }
    for f in files {
        let (audio, a) = load(Path::new(f))?;
        let bpm = a.beatgrid.as_ref().map_or("?".to_owned(), |g| {
            format!(
                "{:.2} (conf {:.2}, 1st beat {:.3}s)",
                g.bpm, g.confidence, g.first_beat_secs
            )
        });
        let key = a.key.as_ref().map_or("?".to_owned(), |k| {
            format!("{} / {} (conf {:.2})", k.name(), k.camelot(), k.confidence)
        });
        let lufs = a
            .loudness_lufs
            .map_or("?".to_owned(), |l| format!("{l:.1} LUFS"));
        println!(
            "{f}\n  {:.1}s @ {} Hz | BPM {bpm} | key {key} | {lufs} | true peak {:.1} dBTP",
            a.duration_secs, audio.sample_rate, a.true_peak_dbtp
        );
    }
    Ok(())
}

/// Adapts the engine to the device callback (headphones get the cue bus in SplitMono/FourChannel).
struct Renderer(Engine);

impl AudioRenderer for Renderer {
    fn render(&mut self, out: &mut OutputBlock<'_>) {
        self.0.render(
            out.master_left,
            out.master_right,
            out.cue_left,
            out.cue_right,
        );
    }
}

fn flag(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1))
        .cloned()
}

fn positional(args: &[String]) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut skip = false;
    for a in args {
        if skip {
            skip = false;
        } else if a.starts_with("--") || a == "-o" {
            skip = true;
        } else {
            out.push(PathBuf::from(a));
        }
    }
    out
}

fn send(h: &mut EngineHandle, c: Command) -> Result<()> {
    h.send(c)
        .map_err(|c| anyhow::anyhow!("engine queue full: {c:?}"))
}

fn play(args: &[String]) -> Result<()> {
    let files = positional(args);
    if files.is_empty() || files.len() > 2 {
        bail!("play needs one or two files");
    }
    let secs: f64 = flag(args, "--secs").map_or(Ok(30.0), |s| s.parse())?;
    let tracks = files.iter().map(|f| load(f)).collect::<Result<Vec<_>>>()?;

    let (mut handle, engine) = create_engine(EngineConfig::default());
    let stream = start_output(
        OutputConfig {
            device_name: None,
            buffer_frames: Some(256),
            sample_rate: Some(48_000),
            routing: CueRouting::MasterOnly,
        },
        Renderer(engine),
    )?;
    eprintln!("output: {:?}", stream.info());
    for (deck, (audio, analysis)) in tracks.iter().enumerate() {
        handle
            .load_deck(deck, Arc::clone(audio), beat_info(analysis))
            .map_err(|_| anyhow::anyhow!("queue full"))?;
        send(&mut handle, Command::Play { deck })?;
    }
    if tracks.len() == 2 {
        send(&mut handle, Command::SetCrossfader(0.0))?;
        send(
            &mut handle,
            Command::Sync {
                deck: 1,
                master: 0,
                max_range: None,
            },
        )?;
    }
    let started = Instant::now();
    while started.elapsed().as_secs_f64() < secs {
        std::thread::sleep(Duration::from_secs(1));
        let s = handle.snapshot();
        let decks: Vec<String> = s
            .decks
            .iter()
            .filter(|d| d.loaded)
            .map(|d| {
                format!(
                    "{:6.1}s {:>6} BPM",
                    d.position_secs,
                    d.effective_bpm.map_or("?".into(), |b| format!("{b:.1}"))
                )
            })
            .collect();
        println!(
            "{} | master {:.2} | dsp {:.1}% | xruns {}",
            decks.join(" | "),
            s.master_vu,
            s.dsp_load * 100.0,
            stream.xruns()
        );
        handle.collect_garbage();
    }
    Ok(())
}

fn mix(args: &[String]) -> Result<()> {
    let files = positional(args);
    let [a, b] = files.as_slice() else {
        bail!("mix needs exactly two files")
    };
    let out_path = PathBuf::from(flag(args, "-o").context("mix needs -o out.wav")?);
    let bars: f64 = flag(args, "--bars").map_or(Ok(16.0), |s| s.parse())?;
    let (audio_a, an_a) = load(a)?;
    let (audio_b, an_b) = load(b)?;
    let (Some(beat_a), Some(beat_b)) = (beat_info(&an_a), beat_info(&an_b)) else {
        bail!("both tracks need a beatgrid to mix");
    };

    let sr = 48_000u32;
    let (mut h, mut engine) = create_engine(EngineConfig {
        sample_rate: sr,
        ..EngineConfig::default()
    });
    h.load_deck(0, Arc::clone(&audio_a), Some(beat_a))
        .map_err(|_| anyhow::anyhow!("queue full"))?;
    h.load_deck(1, Arc::clone(&audio_b), Some(beat_b))
        .map_err(|_| anyhow::anyhow!("queue full"))?;
    for c in [
        Command::SetKeylock { deck: 1, on: true },
        Command::SetCrossfader(-1.0),
        Command::Play { deck: 0 },
    ] {
        send(&mut h, c)?;
    }

    // Start B `bars` before A ends, on A's beat; crossfade over those bars, bass swap halfway.
    let beat_secs = 60.0 / beat_a.bpm;
    let fade_secs = bars * 4.0 * beat_secs;
    let start_b = (an_a.duration_secs - fade_secs - 4.0 * beat_secs).max(0.0);
    let total = start_b + fade_secs + 30.0;
    let block = 512usize;
    let mut out_l = Vec::with_capacity((total * f64::from(sr)) as usize);
    let mut out_r = Vec::with_capacity(out_l.capacity());
    let (mut ml, mut mr, mut cl, mut cr) = (
        vec![0f32; block],
        vec![0f32; block],
        vec![0f32; block],
        vec![0f32; block],
    );
    let mut started_b = false;
    let mut swapped = false;
    let mut t = 0.0;
    while t < total {
        if !started_b && t >= start_b {
            send(
                &mut h,
                Command::Seek {
                    deck: 1,
                    secs: beat_b.first_beat_secs,
                },
            )?;
            send(
                &mut h,
                Command::SetEq {
                    deck: 1,
                    low: 0.0,
                    mid: 1.0,
                    high: 1.0,
                },
            )?;
            send(&mut h, Command::Play { deck: 1 })?;
            send(
                &mut h,
                Command::Sync {
                    deck: 1,
                    master: 0,
                    max_range: None,
                },
            )?;
            started_b = true;
        }
        if started_b {
            let x = ((t - start_b) / fade_secs).clamp(0.0, 1.0);
            #[expect(clippy::cast_possible_truncation, reason = "crossfader position")]
            send(&mut h, Command::SetCrossfader((x * 2.0 - 1.0) as f32))?;
            if !swapped && x >= 0.5 {
                send(
                    &mut h,
                    Command::SetEq {
                        deck: 0,
                        low: 0.0,
                        mid: 1.0,
                        high: 1.0,
                    },
                )?;
                send(
                    &mut h,
                    Command::SetEq {
                        deck: 1,
                        low: 1.0,
                        mid: 1.0,
                        high: 1.0,
                    },
                )?;
                swapped = true;
            }
        }
        engine.render(&mut ml, &mut mr, &mut cl, &mut cr);
        out_l.extend_from_slice(&ml);
        out_r.extend_from_slice(&mr);
        t += block as f64 / f64::from(sr);
    }
    ssa_media::write_wav(
        &out_path,
        &AudioBuffer::from_stereo(sr, out_l, out_r),
        ssa_media::WavFormat::Pcm24,
    )?;
    println!(
        "wrote {} ({:.1}s; B entered at {:.1}s, {bars} bars crossfade)",
        out_path.display(),
        total,
        start_b
    );
    Ok(())
}
