//! The separation job knows its model only through the adapter (SPEC.md §2.8): a fake one, with
//! its own stem, arguments, progress lines and output folder, runs through the same job.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use dubwren_lib::separate::errors::SepError;
use dubwren_lib::separate::plan::{Plan, Request};
use dubwren_lib::separate::queue::Slots;
use dubwren_lib::separate::run::JobControl;
use dubwren_lib::separate::service::{execute, EnvSpec, JobSink, Progress};
use dubwren_lib::splitter::Splitter;

#[derive(Debug)]
struct Fake;

const STEMS: &[&str] = &["voice"];

impl Splitter for Fake {
    fn name(&self) -> &'static str {
        "Fake"
    }
    fn version(&self) -> &'static str {
        "1"
    }
    fn interpreter(&self) -> &'static str {
        "python"
    }
    fn weights(&self, _: &str) -> Vec<(String, String)> {
        Vec::new()
    }
    fn qualities(&self) -> [&'static str; 2] {
        ["one", "one"]
    }
    fn stem_count(&self, _: &str) -> u64 {
        1
    }
    fn plan(&self, _: &Request, _: bool) -> Result<Plan, String> {
        Ok(Plan {
            model: "one".into(),
            stems: STEMS,
            expected_bars: 1,
            flags: "f".into(),
            overlap: None,
            shifts: None,
            segment: None,
            cpu: false,
        })
    }
    /// Run by `/bin/sh`: say half done, then copy the source to the one stem.
    fn split_args(&self, plan: &Plan, out: &Path, input: &Path) -> Vec<String> {
        let dir = self.output_dir(out, &plan.model);
        let script = r#"echo "at 50" >&2; mkdir -p "$1" && cp "$2" "$1/voice.wav""#;
        let mut args: Vec<String> = ["-c", script, "sh"].map(String::from).to_vec();
        args.push(dir.to_string_lossy().into_owned());
        args.push(input.to_string_lossy().into_owned());
        args
    }
    fn env_vars(&self, _: Option<&Path>) -> Vec<(String, String)> {
        Vec::new()
    }
    fn split_env_vars(&self) -> Vec<(String, String)> {
        Vec::new()
    }
    fn progress(&self, line: &str) -> Option<u32> {
        line.strip_prefix("at ")?.parse().ok()
    }
    fn output_dir(&self, out: &Path, _: &str) -> PathBuf {
        out.join("fake")
    }
    fn classify(&self, _: &[String], _: bool) -> SepError {
        SepError::new("E_SEP_FAILED", "The fake failed.", false)
    }
}

#[derive(Default)]
struct Seen(Mutex<Vec<u32>>);

impl JobSink for Seen {
    fn progress(&self, event: &Progress) {
        if event.phase == "separating" {
            self.0.lock().unwrap().push(event.pct);
        }
    }
    fn done(&self, _: &str, _: &serde_json::Value) {}
    fn error(&self, _: &str, _: &SepError) {}
}

#[test]
fn another_adapter_runs_through_the_same_job() {
    let project = std::env::temp_dir().join(format!("dubwren-fake-{}", std::process::id()));
    fs::create_dir_all(project.join("source")).unwrap();
    fs::write(project.join("source/source.json"), r#"{"sha256":"abc"}"#).unwrap();
    // A float32 stereo WAV of two silent frames.
    let mut wav = b"RIFF\x34\0\0\0WAVEfmt \x10\0\0\0\x03\0\x02\0".to_vec();
    wav.extend_from_slice(&44_100_u32.to_le_bytes());
    wav.extend_from_slice(&(44_100_u32 * 8).to_le_bytes());
    wav.extend_from_slice(b"\x08\0\x20\0data\x10\0\0\0");
    wav.extend_from_slice(&[0; 16]);
    fs::write(project.join("source/source.44k1.wav"), wav).unwrap();
    let env = EnvSpec {
        splitter: &Fake,
        python: PathBuf::from("/bin/sh"),
        demucs_version: "1".into(),
        device: "cpu".into(),
        bundle: None,
        ffmpeg: PathBuf::from("/bin/sh"),
        ffprobe: None,
    };
    let request = Request {
        stem_count: 1,
        model: None,
        advanced: None,
    };
    let seen = Seen::default();

    let out = execute(
        "j",
        &project,
        &request,
        &env,
        &Slots::new(1),
        &JobControl::default(),
        &seen,
    );

    let out = out.unwrap();
    assert_eq!(out["key"], "abc|one|1|f");
    assert_eq!(out["stems"], serde_json::json!(["voice"]));
    assert!(Path::new(out["stemsDir"].as_str().unwrap())
        .join("voice.wav")
        .is_file());
    assert!(seen.0.lock().unwrap().contains(&50));
    let _ = fs::remove_dir_all(&project);
}
