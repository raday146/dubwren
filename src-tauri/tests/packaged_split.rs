//! Run by `scripts/release.sh` against the app copied out of the DMG, with no network: the engines
//! in the bundle import a generated tone and split it in both qualities, as the app does (§6 R2).

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::time::Instant;

use dubwren_lib::engine::{Engine, EngineConfig};
use dubwren_lib::import::import_source;
use dubwren_lib::profile::splitter_dir;
use dubwren_lib::separate::errors::SepError;
use dubwren_lib::separate::plan::{Advanced, Request};
use dubwren_lib::separate::queue::Slots;
use dubwren_lib::separate::run::JobControl;
use dubwren_lib::separate::service::{run_job, EnvSpec, JobSink, Progress};
use serde_json::Value;

#[derive(Default)]
struct Outcome(Mutex<Option<Result<Value, SepError>>>);

impl JobSink for Outcome {
    fn progress(&self, _: &Progress) {}
    fn done(&self, _: &str, result: &Value) {
        *self.0.lock().unwrap() = Some(Ok(result.clone()));
    }
    fn error(&self, _: &str, error: &SepError) {
        *self.0.lock().unwrap() = Some(Err(error.clone()));
    }
}

fn split(
    project: &Path,
    env: &EnvSpec,
    model: &str,
    device: Option<&str>,
) -> Result<Value, SepError> {
    let request = Request {
        stem_count: 4,
        model: Some(model.to_owned()),
        advanced: device.map(|device| Advanced {
            device: Some(device.to_owned()),
            ..Advanced::default()
        }),
    };
    let outcome = Outcome::default();
    run_job(
        "release",
        project,
        &request,
        env,
        &Slots::new(1),
        &JobControl::default(),
        &outcome,
    );
    let result = outcome.0.lock().unwrap().take();
    result.expect("the job ends with a result or an error")
}

/// The loudest sample of a float32 WAV.
fn peak(wav: &Path) -> f32 {
    let bytes = std::fs::read(wav).unwrap();
    let data = bytes.windows(4).position(|w| w == b"data").unwrap() + 8;
    bytes[data..]
        .as_chunks::<4>()
        .0
        .iter()
        .map(|b| f32::from_le_bytes(*b).abs())
        .fold(0.0, f32::max)
}

#[test]
#[ignore = "needs a built app: scripts/release.sh"]
fn the_bundled_engines_split_a_tone_in_both_qualities() {
    let app = std::env::var_os("DUBWREN_BUNDLE").expect("DUBWREN_BUNDLE is the path to the .app");
    let contents = PathBuf::from(app).join("Contents");
    let (macos, resources) = (contents.join("MacOS"), contents.join("Resources"));
    let work = std::env::temp_dir().join(format!("dubwren-split-{}", std::process::id()));
    std::fs::create_dir_all(&work).unwrap();
    let tone = work.join("tone.wav");
    let status = Command::new(macos.join("ffmpeg"))
        .args(["-v", "error", "-y", "-f", "lavfi", "-i"])
        .arg("sine=frequency=220:sample_rate=44100:duration=10,volume=4")
        .args(["-ac", "2"])
        .arg(&tone)
        .status()
        .unwrap();
    assert!(status.success(), "the bundled ffmpeg runs");

    let engine = Engine::new(EngineConfig::for_build(false, &macos, &resources));
    let imported = import_source(&engine, &tone, &work.join("projects")).unwrap();
    engine.stop();
    let project = PathBuf::from(imported["projectDir"].as_str().unwrap());

    let splitter = dubwren_lib::splitter::active();
    let env = EnvSpec::bundled(
        splitter,
        splitter_dir(&resources, false),
        macos.join("ffmpeg"),
        Some(macos.join("ffprobe")),
    );
    for model in splitter.qualities() {
        let started = Instant::now();
        let result = match split(&project, &env, model, None) {
            // What the app offers in this case. The GPU of a virtual Mac may have no memory to give.
            Err(error) if error.code == "E_SEP_OOM" => {
                println!("{model}: THE GPU HAS NO MEMORY, so this runs on the processor");
                split(&project, &env, model, Some("cpu"))
            }
            result => result,
        };
        let result = result.unwrap_or_else(|e| panic!("{model}: {e:?}"));
        let stems = PathBuf::from(result["stemsDir"].as_str().unwrap());
        let loudest = ["drums", "bass", "vocals", "other"]
            .map(|stem| peak(&stems.join(format!("{stem}.wav"))))
            .into_iter()
            .fold(0.0, f32::max);
        assert!(loudest > 0.05, "{model}: the stems are silent ({loudest})");
        println!("{model}: split in {:.0?}", started.elapsed());
    }
    std::fs::remove_dir_all(&work).unwrap();
}
