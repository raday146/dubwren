//! Engine sidecar supervision (SPEC.md §2.3, §2.4): spawn the Python engine, talk JSON-RPC 2.0
//! as NDJSON over its stdio, restart it after a crash and stop it when the app quits.
//!
//! The engine runs in its own process group so a stop or restart also sweeps up any wrapper
//! (`uv run`) children. Closing its stdin is the polite shutdown signal: the engine exits on EOF,
//! so it also dies if core itself is killed.

use std::collections::HashMap;
use std::fmt;
use std::fs::{File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, PoisonError, TryLockError};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::profile;
use crate::sidecar::{self, Sidecar, SidecarError};

/// Env var that replaces the whole launch command (whitespace-separated), e.g. for a frozen build.
/// Debug builds only: a shipped app must not run whatever its environment names.
pub const ENGINE_CMD_ENV: &str = "DUBWREN_ENGINE_CMD";
const LOG_ROTATE_BYTES: u64 = 5 * 1024 * 1024;
/// How often a waiting call looks at its cancel flag and at the engine process.
const POLL: Duration = Duration::from_millis(20);
/// How long to wait for a killed engine's process tree to let go of its pipe.
const KILL_WAIT: Duration = Duration::from_secs(2);

#[derive(Debug)]
pub enum EngineError {
    /// The engine process could not be started.
    Spawn(String),
    /// The engine died before answering (the next call restarts it).
    Crashed,
    /// No answer within `EngineConfig::call_timeout`.
    Timeout,
    /// The caller cancelled; the engine was killed if it was working on the call.
    Cancelled,
    /// The engine answered with a JSON-RPC error.
    Rpc { code: i64, message: String },
}

impl fmt::Display for EngineError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Spawn(why) => write!(f, "could not start engine: {why}"),
            Self::Crashed => write!(f, "engine crashed"),
            Self::Timeout => write!(f, "engine call timed out"),
            Self::Cancelled => write!(f, "engine call cancelled"),
            Self::Rpc { code, message } => write!(f, "engine error {code}: {message}"),
        }
    }
}

impl std::error::Error for EngineError {}

/// What to tell the user: the engine's own words for a rejection (too long, no audio stream, ...),
/// else a description of what went wrong.
#[must_use]
pub fn engine_message(err: EngineError) -> String {
    match err {
        EngineError::Rpc { message, .. } => message,
        other => other.to_string(),
    }
}

#[derive(Clone, Debug)]
pub struct EngineConfig {
    pub program: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    /// Engine stderr is appended here line by line (rotated at 5 MB on start).
    pub log_file: Option<PathBuf>,
    pub call_timeout: Duration,
    /// How long `stop` waits for the engine to exit after closing its stdin before killing it.
    pub stop_grace: Duration,
}

impl EngineConfig {
    /// What this build launches: a debug build [`Self::dev`]; a release build the frozen engine in
    /// the app's resources and the sidecars next to its executable, and nothing else (§8.1).
    #[must_use]
    pub fn for_build(dev: bool, exe_dir: &Path, resource_dir: &Path) -> Self {
        if dev {
            return Self::dev();
        }
        // `tauri.bundle.conf.json` puts the PyInstaller `onedir` folder at `engine/`.
        let program = resource_dir.join("engine/dubwren-engine");
        Self::launch(
            program.to_string_lossy().into_owned(),
            vec!["--stdio".to_owned()],
            |sidecar| sidecar::locate(sidecar, Some(exe_dir), None),
        )
    }

    /// Development launch: the engine from the uv project in this repo. A debug build can
    /// replace the whole command with `DUBWREN_ENGINE_CMD`.
    pub fn dev() -> Self {
        let engine_dir = format!("{}/../engine", profile::SOURCE_DIR);
        let requested = std::env::var(ENGINE_CMD_ENV).ok();
        // Never a bare `uv`, which would be looked up on PATH (§2.6): a missing sidecar leaves a
        // path that fails to spawn.
        let uv = sidecar::path_of(Sidecar::Uv).map_or_else(
            |_| "/nonexistent/uv-sidecar-not-found".to_owned(),
            |path| path.to_string_lossy().into_owned(),
        );
        let mut command =
            override_command(requested, cfg!(debug_assertions)).unwrap_or_else(|| {
                [
                    uv.as_str(),
                    "run",
                    "--quiet",
                    "--project",
                    &engine_dir,
                    "python",
                    "-m",
                    "dubwren_engine",
                    "--stdio",
                ]
                .map(String::from)
                .to_vec()
            });
        Self::launch(command.remove(0), command, sidecar::path_of)
    }

    fn launch(
        program: String,
        args: Vec<String>,
        sidecar_path: impl Fn(Sidecar) -> Result<PathBuf, SidecarError>,
    ) -> Self {
        Self {
            program,
            args,
            // The engine runs the bundled ffmpeg/ffprobe, never whatever is on PATH (§2.6).
            env: [
                (Sidecar::Ffmpeg, "DUBWREN_FFMPEG"),
                (Sidecar::Ffprobe, "DUBWREN_FFPROBE"),
            ]
            .into_iter()
            // Always set, empty when missing, so an inherited value never gets through.
            .map(|(sidecar, var)| {
                let path = sidecar_path(sidecar).unwrap_or_default();
                (var.to_owned(), path.to_string_lossy().into_owned())
            })
            .collect(),
            log_file: None,
            call_timeout: Duration::from_secs(60),
            stop_grace: Duration::from_secs(2),
        }
    }
}

/// The command from `ENGINE_CMD_ENV`, split on whitespace. Release builds ignore it.
fn override_command(value: Option<String>, debug_build: bool) -> Option<Vec<String>> {
    if !debug_build {
        return None;
    }
    let command: Vec<String> = value?.split_whitespace().map(String::from).collect();
    (!command.is_empty()).then_some(command)
}

type Reply = Result<Value, EngineError>;

/// Receives the `params` of every `progress` notification the engine sends for one call
/// (Appendix A.3). Runs on the engine's reader thread, so it must return quickly.
pub type ProgressListener = Arc<dyn Fn(&Value) + Send + Sync>;

struct Shared {
    pending: Mutex<HashMap<u64, Sender<Reply>>>,
    listeners: Mutex<HashMap<u64, ProgressListener>>,
    alive: AtomicBool,
}

struct Conn {
    child: Child,
    stdin: Option<ChildStdin>,
    shared: Arc<Shared>,
}

impl Conn {
    fn spawn(config: &EngineConfig) -> Result<Self, EngineError> {
        let mut child = Command::new(&config.program)
            .args(&config.args)
            .envs(config.env.iter().map(|(k, v)| (k, v)))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0)
            .spawn()
            .map_err(|e| EngineError::Spawn(format!("{}: {e}", config.program)))?;
        let shared = Arc::new(Shared {
            pending: Mutex::new(HashMap::new()),
            listeners: Mutex::new(HashMap::new()),
            alive: AtomicBool::new(true),
        });
        let stdout = child.stdout.take().expect("stdout is piped");
        let stderr = child.stderr.take().expect("stderr is piped");
        let stdin = child.stdin.take();
        let reader_shared = Arc::clone(&shared);
        thread::spawn(move || read_replies(stdout, &reader_shared));
        let log = config.log_file.clone();
        thread::spawn(move || forward_stderr(stderr, log));
        Ok(Self {
            child,
            stdin,
            shared,
        })
    }

    fn is_alive(&mut self) -> bool {
        self.shared.alive.load(Ordering::SeqCst) && matches!(self.child.try_wait(), Ok(None))
    }

    /// The direct child is gone, whatever still holds its pipes.
    fn has_exited(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(Some(_)))
    }

    /// Register `id` and write the frame. On failure the engine is considered dead.
    fn send(
        &mut self,
        id: u64,
        frame: &str,
        listener: Option<&ProgressListener>,
    ) -> Result<Receiver<Reply>, ()> {
        let (tx, rx) = mpsc::channel();
        if let Some(listener) = listener {
            self.shared
                .listeners
                .lock()
                .unwrap()
                .insert(id, Arc::clone(listener));
        }
        self.shared.pending.lock().unwrap().insert(id, tx);
        // The reader marks the engine dead before draining, so checking after the insert
        // guarantees we are either drained or see it dead.
        let written = self.shared.alive.load(Ordering::SeqCst)
            && self.stdin.as_mut().is_some_and(|stdin| {
                writeln!(stdin, "{frame}")
                    .and_then(|()| stdin.flush())
                    .is_ok()
            });
        if written {
            Ok(rx)
        } else {
            self.shared.alive.store(false, Ordering::SeqCst);
            self.shared.pending.lock().unwrap().remove(&id);
            self.shared.listeners.lock().unwrap().remove(&id);
            Err(())
        }
    }

    /// Close stdin, give the engine `grace` to exit, then kill its whole process group.
    fn stop(mut self, grace: Duration) {
        drop(self.stdin.take());
        let deadline = Instant::now() + grace;
        while matches!(self.child.try_wait(), Ok(None)) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
        // Also sweeps wrapper children (`uv run` -> python) that outlive the direct child.
        // SAFETY: plain signal to the process group we created for this engine.
        unsafe { libc::kill(-(self.child.id() as i32), libc::SIGKILL) };
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn read_replies(stdout: impl std::io::Read, shared: &Shared) {
    for line in BufReader::new(stdout).lines().map_while(Result::ok) {
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let Some(id) = message.get("id").and_then(Value::as_u64) else {
            forward_progress(&message, shared);
            continue;
        };
        shared.listeners.lock().unwrap().remove(&id);
        let reply = match message.get("error") {
            Some(err) => Err(EngineError::Rpc {
                code: err["code"].as_i64().unwrap_or(0),
                message: err["message"].as_str().unwrap_or_default().to_owned(),
            }),
            None => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
        };
        if let Some(tx) = shared.pending.lock().unwrap().remove(&id) {
            let _ = tx.send(reply);
        }
    }
    shared.alive.store(false, Ordering::SeqCst);
    for (_, tx) in shared.pending.lock().unwrap().drain() {
        let _ = tx.send(Err(EngineError::Crashed));
    }
}

/// A `progress` notification goes to the listener of the call it names (`params.id`); anything
/// else, or one for a call nobody listens to, is dropped.
fn forward_progress(message: &Value, shared: &Shared) {
    if message.get("method").and_then(Value::as_str) != Some("progress") {
        return;
    }
    let params = &message["params"];
    let Some(id) = params.get("id").and_then(Value::as_u64) else {
        return;
    };
    let listener = shared.listeners.lock().unwrap().get(&id).cloned();
    if let Some(listener) = listener {
        listener(params);
    }
}

fn open_log(path: &PathBuf) -> Option<File> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).ok()?;
    }
    if std::fs::metadata(path).is_ok_and(|m| m.len() > LOG_ROTATE_BYTES) {
        let _ = std::fs::rename(path, path.with_extension("log.1"));
    }
    OpenOptions::new().create(true).append(true).open(path).ok()
}

fn forward_stderr(stderr: impl std::io::Read, log_file: Option<PathBuf>) {
    let mut log = log_file.as_ref().and_then(open_log);
    for line in BufReader::new(stderr).lines().map_while(Result::ok) {
        if let Some(file) = log.as_mut() {
            let _ = writeln!(file, "{line}");
        }
    }
}

/// Supervises one engine process. Cheap to share behind an `Arc`.
pub struct Engine {
    config: EngineConfig,
    conn: Mutex<Option<Conn>>,
    next_id: AtomicU64,
    /// The engine answers one request at a time, so a call is sent (and its timeout starts) only
    /// when it is the engine's turn: a quick call queued behind a long job waits instead of
    /// timing out, and a dead engine still fails the call in flight, which frees the turn.
    turn: Mutex<()>,
}

impl Engine {
    pub fn new(config: EngineConfig) -> Self {
        Self {
            config,
            conn: Mutex::new(None),
            next_id: AtomicU64::new(1),
            turn: Mutex::new(()),
        }
    }

    /// Call `method`, starting (or restarting after a crash) the engine first if needed.
    /// A crash while the call is in flight returns `Crashed`; the next call restarts the engine.
    pub fn call(&self, method: &str, params: Value) -> Result<Value, EngineError> {
        self.call_with_timeout(method, params, self.config.call_timeout)
    }

    /// Like `call`, for long jobs that outlast the default `call_timeout`. A call that is not
    /// answered in time stops the engine; the next call starts a new one.
    pub fn call_with_timeout(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, EngineError> {
        self.request(method, params, timeout, None)
    }

    /// Like `call_with_timeout`, and `on_progress` sees every `progress` notification the engine
    /// sends for this call before its reply arrives.
    pub fn call_with_progress(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
        on_progress: ProgressListener,
    ) -> Result<Value, EngineError> {
        self.request(method, params, timeout, Some(on_progress))
    }

    fn request(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
        listener: Option<ProgressListener>,
    ) -> Result<Value, EngineError> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let _turn = self.turn.lock().unwrap_or_else(PoisonError::into_inner);
        let frame = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
        let rx = self.send(id, &frame.to_string(), listener.as_ref())?;
        self.wait_reply(id, &rx, timeout, None, method != "engine.hello")
    }

    /// Like `call_with_progress`, and setting `cancel` ends the call at once by killing the
    /// engine's process group (SPEC A.3 `job.cancel`: an engine busy with this call cannot be
    /// asked to stop it). The next call starts a new engine.
    ///
    /// `on_turn` runs once this call is the engine's only one and returns the cleanup for what a
    /// killed engine leaves half done; the cleanup runs before any other call reaches an engine.
    pub fn call_cancellable<C: FnOnce()>(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
        on_progress: ProgressListener,
        cancel: &AtomicBool,
        on_turn: impl FnOnce() -> C,
    ) -> Result<Value, EngineError> {
        let _turn = loop {
            if cancel.load(Ordering::SeqCst) {
                return Err(EngineError::Cancelled);
            }
            match self.turn.try_lock() {
                Ok(turn) => break turn,
                Err(TryLockError::Poisoned(poisoned)) => break poisoned.into_inner(),
                Err(TryLockError::WouldBlock) => thread::sleep(POLL),
            }
        };
        let cleanup = on_turn();
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let frame = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
        let rx = self.send(id, &frame.to_string(), Some(&on_progress))?;
        let reply = self.wait_reply(id, &rx, timeout, Some(cancel), true);
        if matches!(reply, Err(EngineError::Cancelled | EngineError::Timeout)) {
            cleanup();
        }
        reply
    }

    /// Wait for the reply to call `id`, sent by the caller while holding the turn.
    fn wait_reply(
        &self,
        id: u64,
        rx: &Receiver<Reply>,
        timeout: Duration,
        cancel: Option<&AtomicBool>,
        stop_late: bool,
    ) -> Reply {
        let deadline = Instant::now() + timeout;
        loop {
            match rx.recv_timeout(POLL) {
                Ok(reply) => return reply,
                Err(RecvTimeoutError::Disconnected) => return Err(EngineError::Crashed),
                Err(RecvTimeoutError::Timeout) => {}
            }
            if cancel.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
                self.kill_and_drain(rx);
                return Err(EngineError::Cancelled);
            }
            // Stdout closing is not the only sign of a crash: a child the engine leaves behind
            // can hold the pipe open. Killing the group closes it, after any reply already sent.
            if self.has_exited() {
                // `try_recv` keeps a reply that arrived if `stop` took the engine first.
                let reply = self.kill_and_drain(rx).or_else(|| rx.try_recv().ok());
                return reply.unwrap_or(Err(EngineError::Crashed));
            }
            if Instant::now() >= deadline {
                // It is still busy with this call, so every later one would only wait for it too.
                // A health check does not stop it: the engine may just be slow to start.
                if stop_late {
                    self.kill_and_drain(rx);
                } else {
                    self.remove_pending(id);
                }
                return Err(EngineError::Timeout);
            }
        }
    }

    /// Kill the engine's process group and return what the reader then answers on `rx`.
    fn kill_and_drain(&self, rx: &Receiver<Reply>) -> Option<Reply> {
        let conn = self.conn.lock().unwrap().take()?;
        conn.stop(Duration::ZERO);
        // The reader answers every pending call once the pipe closes, which is when the last
        // process of the group is gone.
        rx.recv_timeout(KILL_WAIT).ok()
    }

    fn has_exited(&self) -> bool {
        self.conn
            .lock()
            .unwrap()
            .as_mut()
            .is_some_and(Conn::has_exited)
    }

    /// Health check (`engine.hello`); also restarts a dead engine.
    pub fn health_check(&self) -> Result<Value, EngineError> {
        self.call("engine.hello", json!({}))
    }

    fn send(
        &self,
        id: u64,
        frame: &str,
        listener: Option<&ProgressListener>,
    ) -> Result<Receiver<Reply>, EngineError> {
        let mut slot = self.conn.lock().unwrap();
        // Second attempt: the first write hit an engine that had just died; nothing was delivered.
        for _ in 0..2 {
            if !slot.as_mut().is_some_and(Conn::is_alive) {
                if let Some(old) = slot.take() {
                    old.stop(Duration::ZERO);
                }
                *slot = Some(Conn::spawn(&self.config)?);
            }
            if let Ok(rx) = slot
                .as_mut()
                .expect("just ensured")
                .send(id, frame, listener)
            {
                return Ok(rx);
            }
        }
        Err(EngineError::Crashed)
    }

    fn remove_pending(&self, id: u64) {
        if let Some(conn) = self.conn.lock().unwrap().as_ref() {
            conn.shared.pending.lock().unwrap().remove(&id);
            conn.shared.listeners.lock().unwrap().remove(&id);
        }
    }

    pub fn is_running(&self) -> bool {
        self.conn
            .lock()
            .unwrap()
            .as_mut()
            .is_some_and(Conn::is_alive)
    }

    /// Process id (also the process group id) of the current engine, if one was started.
    pub fn pid(&self) -> Option<u32> {
        self.conn.lock().unwrap().as_ref().map(|c| c.child.id())
    }

    /// Stop the engine and everything in its process group. Idempotent.
    pub fn stop(&self) {
        if let Some(conn) = self.conn.lock().unwrap().take() {
            conn.stop(self.config.stop_grace);
        }
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::override_command;

    #[test]
    fn the_engine_command_override_works_only_in_debug_builds() {
        let requested = || Some("  my-engine --stdio ".to_owned());

        assert_eq!(
            override_command(requested(), true),
            Some(vec!["my-engine".to_owned(), "--stdio".to_owned()])
        );
        assert_eq!(override_command(requested(), false), None);
    }

    #[test]
    fn a_blank_engine_command_override_is_no_override() {
        assert_eq!(override_command(Some("  ".to_owned()), true), None);
        assert_eq!(override_command(None, true), None);
    }
}
