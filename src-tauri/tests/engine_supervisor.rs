//! Engine sidecar supervision (SPEC.md §2.3, §2.4): hello, stdout hygiene, crash restart and
//! no orphan processes. Uses the real engine from the uv project (`EngineConfig::dev`).

use std::path::PathBuf;
use std::thread::sleep;
use std::time::{Duration, Instant};

use dubwren_lib::engine::{Engine, EngineConfig, EngineError};
use serde_json::{json, Value};

fn temp_log(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("dubwren-test-{}-{name}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    dir.join("engine.log")
}

fn dev_engine(name: &str) -> (Engine, PathBuf) {
    let log = temp_log(name);
    let mut config = EngineConfig::dev();
    config.log_file = Some(log.clone());
    config
        .env
        .push(("DUBWREN_ENGINE_TEST_HANDLERS".into(), "1".into()));
    (Engine::new(config), log)
}

fn fake_engine(script: &str) -> Engine {
    Engine::new(EngineConfig {
        program: "sh".into(),
        args: vec!["-c".into(), script.into()],
        call_timeout: Duration::from_millis(500),
        stop_grace: Duration::from_millis(200),
        ..EngineConfig::dev()
    })
}

fn group_alive(pgid: u32) -> bool {
    // SAFETY: signal 0 only probes for existence.
    unsafe { libc::kill(-(pgid as i32), 0) == 0 }
}

fn wait_until(what: &str, mut cond: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !cond() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        sleep(Duration::from_millis(20));
    }
}

#[test]
fn hello_returns_version_protocol_and_capabilities_in_under_a_second() {
    let (engine, _) = dev_engine("hello");

    let started = Instant::now();
    let result = engine.call("engine.hello", json!({})).unwrap();
    let elapsed = started.elapsed();

    assert_eq!(result["protocol"], 1);
    assert!(result["version"].is_string());
    assert!(result["capabilities"].is_array());
    // The 1 s budget is for a developer machine; shared CI runners start `uv run` slower
    // (measured 1.07 s on GitHub's macos-15), so CI gets a wider margin.
    let budget = if std::env::var_os("CI").is_some() {
        Duration::from_secs(3)
    } else {
        Duration::from_secs(1)
    };
    assert!(elapsed < budget, "cold start + hello took {elapsed:?}");
    let warm = Instant::now();
    engine.call("engine.hello", json!({})).unwrap();
    assert!(warm.elapsed() < Duration::from_millis(200));
}

#[test]
fn stray_print_does_not_corrupt_the_stream_and_stderr_reaches_the_log_file() {
    let (engine, log) = dev_engine("noisy");

    assert_eq!(engine.call("test.noisy", json!({})).unwrap(), json!("ok"));
    assert_eq!(
        engine.call("engine.hello", json!({})).unwrap()["protocol"],
        1
    );

    wait_until("stray print in log file", || {
        std::fs::read_to_string(&log).is_ok_and(|text| text.contains("stray print"))
    });
}

#[test]
fn handler_errors_surface_as_rpc_errors() {
    let (engine, _) = dev_engine("boom");

    match engine.call("test.boom", json!({})) {
        Err(EngineError::Rpc { code, .. }) => assert_eq!(code, -32603),
        other => panic!("expected an RPC error, got {other:?}"),
    }
}

#[test]
fn killing_the_engine_restarts_it_and_the_next_call_succeeds() {
    let (engine, _) = dev_engine("kill");
    engine.call("engine.hello", json!({})).unwrap();
    let first_pid = engine.pid().unwrap();

    // SAFETY: SIGKILL to the engine's own process group, as a crash would.
    unsafe { libc::kill(-(first_pid as i32), libc::SIGKILL) };
    wait_until("engine to be noticed dead", || !engine.is_running());

    let hello: Value = engine.call("engine.hello", json!({})).unwrap();
    assert_eq!(hello["protocol"], 1);
    assert_ne!(engine.pid().unwrap(), first_pid);
    engine.stop();
}

#[test]
fn killing_only_the_launcher_process_still_restarts_and_leaves_no_orphan() {
    let (engine, _) = dev_engine("kill-leader");
    engine.call("engine.hello", json!({})).unwrap();
    let first_pid = engine.pid().unwrap();

    // SAFETY: SIGKILL to the direct child only (e.g. `uv`), leaving any grandchild behind.
    unsafe { libc::kill(first_pid as i32, libc::SIGKILL) };
    wait_until("engine to be noticed dead", || !engine.is_running());

    engine.call("engine.hello", json!({})).unwrap();
    assert!(
        !group_alive_after_sweep(first_pid),
        "old engine group leaked"
    );
    engine.stop();
}

fn group_alive_after_sweep(pgid: u32) -> bool {
    let deadline = Instant::now() + Duration::from_secs(3);
    while group_alive(pgid) && Instant::now() < deadline {
        sleep(Duration::from_millis(20));
    }
    group_alive(pgid)
}

#[test]
fn stopping_the_engine_leaves_no_orphan_process() {
    let (engine, _) = dev_engine("stop");
    engine.call("engine.hello", json!({})).unwrap();
    let pid = engine.pid().unwrap();
    assert!(group_alive(pid));

    engine.stop();

    assert!(
        !group_alive_after_sweep(pid),
        "engine process group still alive after stop"
    );
    assert!(!engine.is_running());
}

#[test]
fn dropping_the_engine_leaves_no_orphan_process() {
    let (engine, _) = dev_engine("drop");
    engine.call("engine.hello", json!({})).unwrap();
    let pid = engine.pid().unwrap();

    drop(engine);

    assert!(
        !group_alive_after_sweep(pid),
        "engine process group still alive after drop"
    );
}

#[test]
fn stop_kills_an_engine_that_ignores_stdin_eof() {
    let engine = fake_engine("sleep 1000");
    // Spawn via a call that times out: the fake never answers.
    assert!(engine.call("engine.hello", json!({})).is_err());
    let pid = engine.pid().unwrap();

    engine.stop();

    assert!(!group_alive_after_sweep(pid));
}

/// The call must end with `Crashed` long before its own timeout. The timeout is far above the
/// time a loaded runner needs to spawn the fake, so only the crash can end the call.
fn assert_crashes_without_waiting_for_the_timeout(script: &str) {
    let engine = fake_engine(script);

    let started = Instant::now();
    let result = engine.call_with_timeout("engine.hello", json!({}), Duration::from_secs(30));

    assert!(
        matches!(result, Err(EngineError::Crashed)),
        "got {result:?}"
    );
    assert!(started.elapsed() < Duration::from_secs(10));
}

#[test]
fn a_crash_during_a_call_returns_crashed_without_waiting_for_the_timeout() {
    assert_crashes_without_waiting_for_the_timeout("read line; exit 1");
}

#[test]
fn a_crash_is_reported_even_while_a_child_of_the_engine_holds_its_stdout() {
    // The fake writes its pid, which is also its process group, so the sweep can be checked.
    let pid_file = temp_log("held-stdout").with_extension("pid");
    assert_crashes_without_waiting_for_the_timeout(&format!(
        "echo $$ > '{}'; sleep 60 & read line; exit 1",
        pid_file.display()
    ));

    let pid = std::fs::read_to_string(pid_file).unwrap().trim().parse();
    assert!(!group_alive_after_sweep(pid.unwrap()));
}

#[test]
fn a_reply_sent_just_before_the_engine_exits_is_not_lost() {
    let engine = fake_engine(
        r#"read line
sleep 60 &
echo '{"jsonrpc":"2.0","id":1,"result":"done"}'
exit 0"#,
    );

    let result = engine.call_with_timeout("engine.hello", json!({}), Duration::from_secs(30));

    assert_eq!(result.unwrap(), json!("done"));
}

#[test]
fn progress_notifications_reach_the_listener_of_their_own_call_before_the_reply() {
    // The fake answers request 1 with two progress frames (one for another request), then the reply.
    let engine = fake_engine(
        r#"read line
echo '{"jsonrpc":"2.0","method":"progress","params":{"id":1,"phase":"p","fraction":0.5}}'
echo '{"jsonrpc":"2.0","method":"progress","params":{"id":99,"phase":"p","fraction":0.9}}'
echo '{"jsonrpc":"2.0","id":1,"result":"done"}'
sleep 5"#,
    );
    let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let sink = std::sync::Arc::clone(&seen);

    let result = engine.call_with_progress(
        "prep.apply",
        json!({}),
        Duration::from_secs(5),
        std::sync::Arc::new(move |p| sink.lock().unwrap().push(p["fraction"].as_f64().unwrap())),
    );

    assert_eq!(result.unwrap(), json!("done"));
    assert_eq!(*seen.lock().unwrap(), vec![0.5]);
}

#[test]
fn a_call_times_out_when_the_engine_never_answers() {
    let engine = fake_engine("sleep 1000");

    assert!(matches!(
        engine.call("engine.hello", json!({})),
        Err(EngineError::Timeout)
    ));
}

/// The first engine never answers; whatever starts after it does.
#[test]
fn a_job_that_times_out_does_not_hold_up_the_next_one() {
    let first = std::env::temp_dir().join(format!("dubwren-late-{}", std::process::id()));
    let _ = std::fs::remove_file(&first);
    let engine = fake_engine(&format!(
        r#"if [ ! -e '{0}' ]; then : > '{0}'; sleep 1000; fi
read request; echo '{{"jsonrpc":"2.0","id":2,"result":"done"}}'; sleep 5"#,
        first.display()
    ));
    let cleaned = std::cell::Cell::new(false);
    let late = engine.call_cancellable(
        "render.mix",
        json!({}),
        Duration::from_millis(500),
        std::sync::Arc::new(|_| {}),
        &std::sync::atomic::AtomicBool::new(false),
        || || cleaned.set(true),
    );
    assert!(matches!(late, Err(EngineError::Timeout)));
    assert!(cleaned.get(), "nothing is half done");
    assert!(!engine.is_running());

    let next = engine.call_with_timeout("render.mix", json!({}), Duration::from_secs(5));
    let _ = std::fs::remove_file(&first);
    assert_eq!(next.unwrap(), json!("done"));
}

#[test]
fn a_quick_call_waits_its_turn_behind_a_long_job_instead_of_timing_out() {
    // The engine serves one request at a time: it answers #1 after a second, only then reads #2.
    // `fake_engine`'s call timeout is 0.5 s, shorter than the wait for the long job.
    let engine = std::sync::Arc::new(fake_engine(
        r#"read a; sleep 1; echo '{"jsonrpc":"2.0","id":1,"result":"slow"}'
read b; echo '{"jsonrpc":"2.0","id":2,"result":"fast"}'; sleep 5"#,
    ));
    let long = std::sync::Arc::clone(&engine);
    let job = std::thread::spawn(move || {
        long.call_with_timeout("prep.apply", json!({}), Duration::from_secs(5))
    });
    sleep(Duration::from_millis(150));

    let quick = engine.call("prep.plan", json!({}));

    assert_eq!(quick.unwrap(), json!("fast"));
    assert_eq!(job.join().unwrap().unwrap(), json!("slow"));
}
