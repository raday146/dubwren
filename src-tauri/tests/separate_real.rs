//! Separation with the real engine that goes into the app (`scripts/fetch-splitter.sh`). Every
//! test skips when it or the fetched ffmpeg sidecar is missing, so CI without them stays green. The 4-minute measurement is `#[ignore]`: run it with
//! `cargo test -p dubwren --test separate_real -- --ignored --nocapture`.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use dubwren_lib::separate::errors::SepError;
use dubwren_lib::separate::plan::{Advanced, Request};
use dubwren_lib::separate::queue::Slots;
use dubwren_lib::separate::run::JobControl;
use dubwren_lib::separate::service::{run_job, EnvSpec, JobSink, Progress};
use dubwren_lib::sidecar::{self, Sidecar};
use serde_json::Value;

const SR: u32 = 44_100;

#[derive(Default)]
struct Events {
    progress: Mutex<Vec<(Instant, String, u32)>>,
    outcome: Mutex<Option<(Instant, Result<Value, SepError>)>>,
}

impl JobSink for Events {
    fn progress(&self, e: &Progress) {
        self.progress
            .lock()
            .unwrap()
            .push((Instant::now(), e.phase.to_owned(), e.pct));
    }
    fn done(&self, _: &str, result: &Value) {
        *self.outcome.lock().unwrap() = Some((Instant::now(), Ok(result.clone())));
    }
    fn error(&self, _: &str, error: &SepError) {
        *self.outcome.lock().unwrap() = Some((Instant::now(), Err(error.clone())));
    }
}

struct Scratch(PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn real_env() -> Option<EnvSpec> {
    let bundle = Path::new(env!("CARGO_MANIFEST_DIR")).join("../target/splitter");
    let ffmpeg = sidecar::path_of(Sidecar::Ffmpeg).ok()?;
    if !bundle.join("files.json").is_file() {
        eprintln!("skipping: {} is not built", bundle.display());
        return None;
    }
    Some(EnvSpec::bundled(
        dubwren_lib::splitter::active(),
        bundle,
        ffmpeg,
        sidecar::path_of(Sidecar::Ffprobe).ok(),
    ))
}

/// Deterministic synthetic music-ish signal (tones, a kick, noise hats); float32 stereo WAV.
fn write_synthetic_wav(path: &Path, seconds: u32) {
    let frames = seconds * SR;
    let mut data = Vec::with_capacity(frames as usize * 8 + 44);
    let mut noise: u32 = 12_345;
    data.extend_from_slice(b"RIFF");
    data.extend_from_slice(&(36 + frames * 8).to_le_bytes());
    data.extend_from_slice(b"WAVEfmt ");
    data.extend_from_slice(&16_u32.to_le_bytes());
    data.extend_from_slice(&3_u16.to_le_bytes());
    data.extend_from_slice(&2_u16.to_le_bytes());
    data.extend_from_slice(&SR.to_le_bytes());
    data.extend_from_slice(&(SR * 8).to_le_bytes());
    data.extend_from_slice(&8_u16.to_le_bytes());
    data.extend_from_slice(&32_u16.to_le_bytes());
    data.extend_from_slice(b"data");
    data.extend_from_slice(&(frames * 8).to_le_bytes());
    for n in 0..frames {
        let t = f64::from(n) / f64::from(SR);
        noise = noise.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        let hiss = (f64::from(noise >> 8) / f64::from(1_u32 << 24) - 0.5) * 0.1;
        let beat = (t * 2.0).fract();
        let kick = (-beat * 20.0).exp() * (2.0 * std::f64::consts::PI * 60.0 * beat).sin() * 0.5;
        let tone = 0.2 * (2.0 * std::f64::consts::PI * 110.0 * t).sin()
            + 0.1 * (2.0 * std::f64::consts::PI * 440.0 * t).sin();
        let hat = if (t * 4.0).fract() < 0.05 { hiss } else { 0.0 };
        let left = (tone + kick + hat) as f32;
        let right = (0.9 * (tone + kick) + hat) as f32;
        data.extend_from_slice(&left.to_le_bytes());
        data.extend_from_slice(&right.to_le_bytes());
    }
    fs::write(path, data).unwrap();
}

fn project(seconds: u32, tag: &str) -> (Scratch, PathBuf) {
    let root = std::env::temp_dir().join(format!("dubwren-real-{tag}-{}", std::process::id()));
    let project = root.join("proj");
    fs::create_dir_all(project.join("source")).unwrap();
    write_synthetic_wav(&project.join("source/source.44k1.wav"), seconds);
    fs::write(
        project.join("source/source.json"),
        r#"{"sha256":"real-test"}"#,
    )
    .unwrap();
    (Scratch(root), project)
}

fn four() -> Request {
    Request {
        stem_count: 4,
        model: None,
        advanced: None,
    }
}

fn stem_folders(project: &Path) -> Vec<String> {
    fs::read_dir(project.join("stems"))
        .map(|d| {
            d.flatten()
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default()
}

#[test]
fn real_demucs_separates_a_short_clip_then_hits_the_cache() {
    let Some(env) = real_env() else { return };
    let (_scratch, project) = project(12, "short");
    let slots = Slots::new(1);

    let first = Events::default();
    run_job(
        "r1",
        &project,
        &four(),
        &env,
        &slots,
        &JobControl::default(),
        &first,
    );
    let (_, outcome) = first.outcome.lock().unwrap().take().unwrap();
    let result = outcome.unwrap_or_else(|e| panic!("separation failed: {e:?}"));
    assert_eq!(result["cached"], false);
    let dir = PathBuf::from(result["stemsDir"].as_str().unwrap());
    for stem in ["drums", "bass", "vocals", "other"] {
        assert!(dir.join(format!("{stem}.wav")).is_file(), "{stem}");
    }
    assert!(dir.join("separation.json").is_file());
    assert_eq!(stem_folders(&project).len(), 1, "no temp folder left");
    let progress = first.progress.lock().unwrap();
    assert!(
        progress
            .iter()
            .any(|(_, p, pct)| p == "separating" && *pct > 0 && *pct < 100),
        "no real intermediate progress: {:?}",
        progress
            .iter()
            .map(|(_, p, c)| format!("{p}:{c}"))
            .collect::<Vec<_>>()
    );
    drop(progress);

    let second = Events::default();
    let started = Instant::now();
    run_job(
        "r2",
        &project,
        &four(),
        &env,
        &slots,
        &JobControl::default(),
        &second,
    );
    let (_, outcome) = second.outcome.lock().unwrap().take().unwrap();
    assert_eq!(outcome.unwrap()["cached"], true);
    assert!(started.elapsed() < Duration::from_secs(1));
}

#[test]
fn real_demucs_counts_one_bar_per_shift() {
    let Some(env) = real_env() else { return };
    let (_scratch, project) = project(8, "shifts");
    let req = Request {
        advanced: Some(Advanced {
            shifts: Some(2),
            ..Advanced::default()
        }),
        ..four()
    };
    let sink = Events::default();
    run_job(
        "r1",
        &project,
        &req,
        &env,
        &Slots::new(1),
        &JobControl::default(),
        &sink,
    );
    let (_, outcome) = sink.outcome.lock().unwrap().take().unwrap();
    outcome.unwrap_or_else(|e| panic!("separation failed: {e:?}"));
    // With two bars the overall percentage must pass 50 only after the first bar finished, so it
    // never jumps backwards when the second bar restarts at 0%.
    let pcts: Vec<u32> = sink
        .progress
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, p, _)| p == "separating")
        .map(|(_, _, c)| *c)
        .collect();
    assert!(
        pcts.windows(2).all(|w| w[1] >= w[0]),
        "went backwards: {pcts:?}"
    );
}

/// A measurement (not a regression test): a 4-minute track, then a cancel.
#[test]
#[ignore = "takes about a minute; run manually with --ignored --nocapture"]
fn four_minute_track_progress_and_cancel_timing() {
    let Some(env) = real_env() else { return };
    let (_scratch, project) = project(240, "four-min");
    let slots = Arc::new(Slots::new(1));

    let sink = Events::default();
    let started = Instant::now();
    run_job(
        "m1",
        &project,
        &four(),
        &env,
        &slots,
        &JobControl::default(),
        &sink,
    );
    let (end, outcome) = sink.outcome.lock().unwrap().take().unwrap();
    outcome.unwrap_or_else(|e| panic!("separation failed: {e:?}"));
    let progress = sink.progress.lock().unwrap();
    let separating: Vec<&(Instant, String, u32)> = progress
        .iter()
        .filter(|(_, p, _)| p == "separating")
        .collect();
    let gaps: Vec<Duration> = separating.windows(2).map(|w| w[1].0 - w[0].0).collect();
    println!(
        "4-min separation: {:.1}s, {} progress events, min gap {:?}, last pct {}",
        (end - started).as_secs_f32(),
        separating.len(),
        gaps.iter().min(),
        separating.last().map_or(0, |e| e.2)
    );
    drop(progress);

    // Cancel run: different flags so it is not a cache hit.
    let req = Request {
        advanced: Some(Advanced {
            overlap: Some(0.1),
            ..Advanced::default()
        }),
        ..four()
    };
    let control = Arc::new(JobControl::default());
    let sink = Arc::new(Events::default());
    let (c2, s2, p2, e2, sl2) = (
        control.clone(),
        sink.clone(),
        project.clone(),
        env.clone(),
        slots.clone(),
    );
    let job = thread::spawn(move || run_job("m2", &p2, &req, &e2, &sl2, &c2, &*s2));
    while !sink
        .progress
        .lock()
        .unwrap()
        .iter()
        .any(|(_, p, c)| p == "separating" && *c >= 20)
    {
        thread::sleep(Duration::from_millis(50));
    }
    let cancel_at = Instant::now();
    control.cancel();
    job.join().unwrap();
    let (done_at, outcome) = sink.outcome.lock().unwrap().take().unwrap();
    println!(
        "cancel at ~20%: job ended {:?} after cancel, outcome {:?}",
        done_at - cancel_at,
        outcome.as_ref().err().map(|e| e.code)
    );
    assert_eq!(outcome.unwrap_err().code, "E_JOB_CANCELLED");
    assert!(done_at - cancel_at < Duration::from_secs(3));
    assert_eq!(
        stem_folders(&project).len(),
        1,
        "only the first run's stems remain"
    );
}
