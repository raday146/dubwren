//! Supervising one splitter process (§2.6, §4.3): argument array, own process group, isolation
//! environment, tqdm progress, cancel by killing the whole group.

use std::collections::VecDeque;
use std::io::Read;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use super::errors::{SepError, TAIL_LINES};
use super::progress::{BarTracker, LineSplitter};
use crate::splitter::Splitter;

/// Shared between the running job and whoever cancels it.
#[derive(Default)]
pub struct JobControl {
    cancelled: AtomicBool,
    /// Process group of the running splitter; 0 while none runs.
    pgid: AtomicI32,
}

impl JobControl {
    #[must_use]
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    #[must_use]
    pub fn flag(&self) -> &AtomicBool {
        &self.cancelled
    }

    /// Kills the whole process tree right away. Safe before, during and after the run: the flag
    /// is set first and `run` re-checks it after publishing the group id, so one side always wins.
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        self.kill_group();
    }

    fn kill_group(&self) {
        let pgid = self.pgid.load(Ordering::SeqCst);
        if pgid > 0 {
            // SAFETY: plain signal to the process group we created for this job.
            unsafe { libc::kill(-pgid, libc::SIGKILL) };
        }
    }
}

pub struct RunSpec {
    pub python: PathBuf,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub expected_bars: u32,
    pub splitter: &'static dyn Splitter,
}

#[derive(Debug)]
pub enum Outcome {
    Finished,
    Cancelled,
    Failed(SepError),
}

/// The §2.6 isolation variables, a sanitized `PATH` with the bundled ffmpeg first, the splitter's
/// own and the few inherited variables it needs. `models_dir` holds the weights inside the app.
#[must_use]
pub fn isolation_env(
    splitter: &dyn Splitter,
    bin_dir: &Path,
    models_dir: Option<&Path>,
) -> Vec<(String, String)> {
    let mut env = vec![
        ("PYTHONNOUSERSITE".to_owned(), "1".to_owned()),
        ("PYTHONUNBUFFERED".to_owned(), "1".to_owned()),
        (
            "PATH".to_owned(),
            format!("{}:/usr/bin:/bin:/usr/sbin:/sbin", bin_dir.display()),
        ),
    ];
    env.extend(splitter.env_vars(models_dir));
    for inherited in ["HOME", "USER", "TMPDIR", "LANG", "LC_ALL"] {
        if let Ok(value) = std::env::var(inherited) {
            env.push((inherited.to_owned(), value));
        }
    }
    env
}

fn is_progress_line(line: &str) -> bool {
    line.contains("%|")
}

fn remember(tail: &Mutex<VecDeque<String>>, line: String) {
    if is_progress_line(&line) || line.trim().is_empty() {
        return;
    }
    let mut tail = tail.lock().unwrap();
    if tail.len() == TAIL_LINES {
        tail.pop_front();
    }
    tail.push_back(line);
}

fn drain_stdout(
    mut stdout: impl Read + Send + 'static,
    tail: Arc<Mutex<VecDeque<String>>>,
) -> thread::JoinHandle<()> {
    thread::spawn(move || {
        let (mut split, mut buf) = (LineSplitter::default(), [0_u8; 4096]);
        while let Ok(n) = stdout.read(&mut buf) {
            if n == 0 {
                break;
            }
            split
                .push(&buf[..n])
                .into_iter()
                .for_each(|l| remember(&tail, l));
        }
        if let Some(l) = split.finish() {
            remember(&tail, l);
        }
    })
}

/// A script written a moment ago can still be open for writing in a concurrently forked
/// child ("Text file busy"); that clears within milliseconds, so retry briefly.
fn spawn_retrying(cmd: &mut Command) -> std::io::Result<Child> {
    let mut tries = 0;
    loop {
        match cmd.spawn() {
            Err(e) if e.raw_os_error() == Some(libc::ETXTBSY) && tries < 20 => {
                tries += 1;
                thread::sleep(Duration::from_millis(25));
            }
            other => return other,
        }
    }
}

/// Runs the splitter to completion, calling `on_fraction` (0..=1, overall across bars) for every
/// progress line. Blocks; kill it from another thread with `JobControl::cancel`.
pub fn run(spec: &RunSpec, control: &JobControl, on_fraction: &mut dyn FnMut(f32)) -> Outcome {
    let mut cmd = Command::new(&spec.python);
    cmd.args(&spec.args)
        .env_clear()
        .envs(spec.env.iter().map(|(k, v)| (k, v)))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0);
    let mut child = match spawn_retrying(&mut cmd) {
        Ok(child) => child,
        Err(e) => {
            return Outcome::Failed(SepError::new(
                "E_SEP_SPAWN",
                format!("Could not start the separation engine: {e}"),
                false,
            ));
        }
    };
    let pgid = i32::try_from(child.id()).unwrap_or(0);
    control.pgid.store(pgid, Ordering::SeqCst);
    if control.is_cancelled() {
        control.kill_group();
    }
    let tail = Arc::new(Mutex::new(VecDeque::new()));
    let out_thread = drain_stdout(child.stdout.take().expect("stdout is piped"), tail.clone());
    let mut stderr = child.stderr.take().expect("stderr is piped");
    let (mut split, mut buf) = (LineSplitter::default(), [0_u8; 4096]);
    let mut bars = BarTracker::new(spec.expected_bars);
    let mut handle_line = |line: String| match spec.splitter.progress(&line) {
        Some(pct) => on_fraction(bars.feed(pct)),
        None => remember(&tail, line),
    };
    while let Ok(n) = stderr.read(&mut buf) {
        if n == 0 {
            break;
        }
        split.push(&buf[..n]).into_iter().for_each(&mut handle_line);
    }
    if let Some(line) = split.finish() {
        handle_line(line);
    }
    let status = child.wait();
    // A surviving grandchild could hold the pipes open; the group kill is the backstop.
    control.kill_group();
    control.pgid.store(0, Ordering::SeqCst);
    let _ = out_thread.join();
    let tail: Vec<String> = tail.lock().unwrap().iter().cloned().collect();
    match status {
        _ if control.is_cancelled() => Outcome::Cancelled,
        Ok(s) if s.success() => Outcome::Finished,
        Ok(s) => Outcome::Failed(spec.splitter.classify(&tail, s.signal().is_some())),
        Err(e) => Outcome::Failed(spec.splitter.classify(&[e.to_string()], false)),
    }
}

#[cfg(test)]
pub mod tests {
    use std::time::Instant;

    use super::*;
    use crate::splitter;
    use crate::testutil::{write_exec, Tmp};

    /// A `python` stand-in: `/bin/sh` script. Finds `-n`, `-o` and the input like Demucs does.
    pub fn fake_python(dir: &Path, body: &str) -> PathBuf {
        let path = dir.join("fake-python");
        let script = format!(
            "#!/bin/sh\nwhile [ $# -gt 0 ]; do case \"$1\" in -n) model=$2; shift;; -o) out=$2; shift;; esac; last=$1; shift; done\n{body}\n"
        );
        write_exec(&path, &script);
        path
    }

    fn spec(python: PathBuf, bars: u32) -> RunSpec {
        RunSpec {
            python,
            args: vec![
                "-n".into(),
                "htdemucs".into(),
                "-o".into(),
                "/dev/null".into(),
                "in.wav".into(),
            ],
            env: isolation_env(splitter::active(), Path::new("/nonexistent-bin"), None),
            expected_bars: bars,
            splitter: splitter::active(),
        }
    }

    #[test]
    fn progress_chains_two_bars_and_a_clean_exit_finishes() {
        let t = Tmp::new("run");
        let py = fake_python(
            &t.0,
            "printf '  0%%|x\\r 50%%|x\\r100%%|x\\r100%%|x\\n  0%%|x\\r 50%%|x\\r100%%|x\\n' >&2",
        );
        let mut seen = Vec::new();
        let outcome = run(&spec(py, 2), &JobControl::default(), &mut |f| seen.push(f));
        assert!(matches!(outcome, Outcome::Finished), "{outcome:?}");
        assert!((seen[1] - 0.25).abs() < 1e-6);
        assert!((seen.last().unwrap() - 1.0).abs() < 1e-6);
        assert!(seen.windows(2).all(|w| w[1] >= w[0]), "monotonic: {seen:?}");
    }

    #[test]
    fn the_child_gets_the_isolation_env_and_nothing_inherited() {
        let t = Tmp::new("run");
        let dump = t.0.join("env.txt");
        std::env::set_var("DUBWREN_LEAK_CHECK", "leaked");
        let py = fake_python(&t.0, &format!("env > {}", dump.display()));
        let mut s = spec(py, 1);
        s.env = isolation_env(
            splitter::active(),
            Path::new("/bundled/bin"),
            Some(Path::new("/app/models")),
        );
        assert!(matches!(
            run(&s, &JobControl::default(), &mut |_| {}),
            Outcome::Finished
        ));
        let env = std::fs::read_to_string(dump).unwrap();
        for want in [
            "PYTHONNOUSERSITE=1",
            "PYTHONUNBUFFERED=1",
            "PYTORCH_ENABLE_MPS_FALLBACK=1",
            "HF_HOME=/app/models",
            "TORCH_HOME=/app/models",
            "PATH=/bundled/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        ] {
            assert!(env.lines().any(|l| l == want), "missing {want}:\n{env}");
        }
        assert!(!env.contains("DUBWREN_LEAK_CHECK"));
    }

    #[test]
    fn without_a_models_folder_none_is_named() {
        let env = isolation_env(splitter::active(), Path::new("/b"), None);
        assert!(env.iter().all(|(k, _)| k != "HF_HOME" && k != "TORCH_HOME"));
    }

    #[test]
    fn arguments_reach_the_child_unsplit_and_unexpanded() {
        let t = Tmp::new("run");
        let dump = t.0.join("args.txt");
        // The fake's own arg loop eats argv, so dump `$@` before it runs.
        let path = t.0.join("dump-python");
        write_exec(
            &path,
            &format!("#!/bin/sh\nprintf '%s\\n' \"$@\" > {}\n", dump.display()),
        );
        let mut s = spec(path, 1);
        // No shell: spaces, `$(...)` and `*` stay literal single arguments.
        s.args = vec!["a b".into(), "$(touch pwned)".into(), "*".into()];
        assert!(matches!(
            run(&s, &JobControl::default(), &mut |_| {}),
            Outcome::Finished
        ));
        assert_eq!(
            std::fs::read_to_string(dump).unwrap(),
            "a b\n$(touch pwned)\n*\n"
        );
        assert!(!t.0.join("pwned").exists());
    }

    #[test]
    fn the_child_leads_its_own_process_group() {
        let t = Tmp::new("run");
        let dump = t.0.join("pgid.txt");
        let py = fake_python(
            &t.0,
            &format!("ps -o pid=,pgid= -p $$ > {}", dump.display()),
        );
        assert!(matches!(
            run(&spec(py, 1), &JobControl::default(), &mut |_| {}),
            Outcome::Finished
        ));
        let text = std::fs::read_to_string(dump).unwrap();
        let mut ids = text.split_whitespace();
        assert_eq!(ids.next(), ids.next(), "pid == pgid: {text}");
    }

    #[test]
    fn failure_carries_the_last_20_non_progress_lines() {
        let t = Tmp::new("run");
        let py = fake_python(
            &t.0,
            "printf ' 10%%|x\\r' >&2; i=1; while [ $i -le 30 ]; do echo \"line $i\" >&2; i=$((i+1)); done; echo 'ValueError: odd' >&2; exit 1",
        );
        let Outcome::Failed(err) = run(&spec(py, 1), &JobControl::default(), &mut |_| {}) else {
            panic!("expected failure");
        };
        assert_eq!(err.code, "E_SEP_FAILED");
        let details = err.details.unwrap();
        assert_eq!(details.lines().count(), 20);
        assert!(details.ends_with("ValueError: odd") && !details.contains("%|"));
    }

    #[test]
    fn oom_text_maps_to_oom() {
        let t = Tmp::new("run");
        let py = fake_python(
            &t.0,
            "echo 'RuntimeError: MPS backend out of memory' >&2; exit 1",
        );
        let Outcome::Failed(err) = run(&spec(py, 1), &JobControl::default(), &mut |_| {}) else {
            panic!("expected failure");
        };
        assert_eq!((err.code, err.retryable), ("E_SEP_OOM", true));
    }

    #[test]
    fn a_missing_interpreter_is_a_spawn_failure() {
        let outcome = run(
            &spec(PathBuf::from("/nonexistent/python"), 1),
            &JobControl::default(),
            &mut |_| {},
        );
        assert!(matches!(outcome, Outcome::Failed(e) if e.code == "E_SEP_SPAWN"));
    }

    #[test]
    fn cancel_kills_the_child_and_its_grandchildren_fast() {
        let t = Tmp::new("run");
        let pidfile = t.0.join("grandchild.pid");
        let py = fake_python(
            &t.0,
            &format!(
                "sleep 60 & echo $! > {}; printf '  5%%|x\\r' >&2; wait",
                pidfile.display()
            ),
        );
        let control = Arc::new(JobControl::default());
        let c2 = control.clone();
        let waited_for = pidfile.clone();
        let canceller = thread::spawn(move || {
            // Cancel only once the script is up (the file holds a full pid).
            let deadline = Instant::now() + Duration::from_secs(10);
            while Instant::now() < deadline
                && !std::fs::read_to_string(&waited_for).is_ok_and(|s| s.ends_with('\n'))
            {
                thread::sleep(Duration::from_millis(20));
            }
            thread::sleep(Duration::from_millis(200));
            c2.cancel();
            Instant::now()
        });
        let outcome = run(&spec(py, 1), &control, &mut |_| {});
        let returned = Instant::now();
        let cancelled_at = canceller.join().unwrap();
        assert!(matches!(outcome, Outcome::Cancelled), "{outcome:?}");
        assert!(returned.duration_since(cancelled_at) < Duration::from_secs(3));
        let pid: i32 = std::fs::read_to_string(pidfile)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        thread::sleep(Duration::from_millis(100));
        // SAFETY: signal 0 only probes for existence.
        assert_ne!(
            unsafe { libc::kill(pid, 0) },
            0,
            "grandchild {pid} survived"
        );
    }

    #[test]
    fn cancelling_before_the_process_starts_still_stops_it() {
        let t = Tmp::new("run");
        let py = fake_python(&t.0, "sleep 60");
        let control = JobControl::default();
        control.cancel();
        let started = Instant::now();
        assert!(matches!(
            run(&spec(py, 1), &control, &mut |_| {}),
            Outcome::Cancelled
        ));
        assert!(started.elapsed() < Duration::from_secs(3));
    }
}
