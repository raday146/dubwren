//! The window of the memory check (`just check-memory`). Never shipped.

use std::{ffi::CStr, fs, io::Write, path::PathBuf, sync::mpsc, thread, time::Duration};

use objc2::{class, msg_send, rc::Retained, runtime::AnyObject, sel};
use objc2_core_foundation::CGPoint;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

fn out() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../out")
}

fn write_log(line: &str) {
    println!("{line}");
    let file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(out().join("s1.log"));
    if let Ok(mut file) = file {
        let _ = writeln!(file, "{line}");
    }
}

/// Activity Monitor's "Memory" (phys footprint) of one process: now, and its lifetime peak, in MB.
fn footprint(pid: i32) -> Option<(u64, u64)> {
    let mut info: libc::rusage_info_v4 = unsafe { std::mem::zeroed() };
    let buffer = std::ptr::addr_of_mut!(info).cast();
    let ok = unsafe { libc::proc_pid_rusage(pid, libc::RUSAGE_INFO_V4, buffer) } == 0;
    ok.then(|| {
        (
            info.ri_phys_footprint >> 20,
            info.ri_lifetime_max_phys_footprint >> 20,
        )
    })
}

/// The webview lives in WebKit's own processes; private SPI is the reliable way to their pids.
fn measure(app: &AppHandle) -> String {
    sample(app).1
}

/// Webview + gpu now, in MB, and the whole reading in words.
fn sample(app: &AppHandle) -> (u64, String) {
    let Some(window) = app.get_webview_window("main") else {
        return (0, "no window".into());
    };
    let (send, receive) = mpsc::channel();
    let asked = window.with_webview(move |webview| {
        let webview = webview.inner().cast::<AnyObject>();
        let mut pids = [0i32; 2];
        unsafe {
            let webview = &*webview;
            let web = sel!(_webProcessIdentifier);
            let responds: bool = msg_send![webview, respondsToSelector: web];
            if responds {
                pids[0] = msg_send![webview, _webProcessIdentifier];
            }
            let gpu = sel!(_gpuProcessIdentifier);
            let responds: bool = msg_send![webview, respondsToSelector: gpu];
            if responds {
                pids[1] = msg_send![webview, _gpuProcessIdentifier];
            }
        }
        let _ = send.send(pids);
    });
    let pids = match (asked, receive.recv_timeout(Duration::from_secs(2))) {
        (Ok(()), Ok(pids)) => pids,
        _ => return (0, "webview did not answer".into()),
    };
    let total = pids
        .iter()
        .filter(|pid| **pid > 0)
        .filter_map(|pid| footprint(*pid))
        .map(|(now, _)| now)
        .sum();
    let line = ["webview", "gpu", "core"]
        .iter()
        .zip([pids[0], pids[1], std::process::id() as i32])
        .map(|(name, pid)| match footprint(pid).filter(|_| pid > 0) {
            Some((now, peak)) => format!("{name} {now} MB (peak {peak})"),
            None => format!("{name} n/a"),
        })
        .collect::<Vec<_>>()
        .join(", ");
    (total, line)
}

#[tauri::command]
fn config() -> Value {
    let flag = |name| std::env::var_os(name).is_some();
    let seconds = std::env::var("S1_SECONDS").unwrap_or_default();
    json!({ "dir": out().join("stems"), "auto": flag("S1_AUTO"), "mute": flag("S1_MUTE"), "split": flag("S1_SPLIT"), "master": flag("S1_MASTER"), "seconds": seconds })
}

#[tauri::command]
fn quit(app: AppHandle, failed: Option<bool>) {
    app.exit(i32::from(failed.unwrap_or_default()));
}

/// Sends an event through AppKit as a key press or a click would come, menu shortcuts and all.
fn send(app: &AppHandle, make: impl Fn(isize) -> Vec<Retained<AnyObject>> + Send + 'static) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let _ = window.clone().run_on_main_thread(move || unsafe {
        let Ok(ns_window) = window.ns_window() else {
            return;
        };
        let ns_window = &*ns_window.cast::<AnyObject>();
        let ns_app: *const AnyObject = msg_send![class!(NSApplication), sharedApplication];
        let _: () = msg_send![ns_app, activateIgnoringOtherApps: true];
        let _: () = msg_send![ns_window, makeKeyAndOrderFront: std::ptr::null::<AnyObject>()];
        let number: isize = msg_send![ns_window, windowNumber];
        for event in make(number) {
            let _: () = msg_send![ns_app, sendEvent: &*event];
        }
    });
}

fn ns_string(text: &CStr) -> Retained<AnyObject> {
    unsafe { msg_send![class!(NSString), stringWithUTF8String: text.as_ptr()] }
}

const SHIFT: usize = 1 << 17;
const OPTION: usize = 1 << 19;
const COMMAND: usize = 1 << 20;

/// Makes the window the one that keys go to.
#[tauri::command]
fn activate(app: AppHandle) {
    send(&app, |_| Vec::new());
}

/// ⌘Z, or ⇧⌘Z.
#[tauri::command]
fn native_key(app: AppHandle, shift: bool) {
    send(&app, move |window| {
        let flags = COMMAND | if shift { SHIFT } else { 0 };
        let typed = ns_string(if shift { c"Z" } else { c"z" });
        // Key down (10), then up (11). 6 is the Z key.
        [10usize, 11]
            .map(|kind| unsafe {
                msg_send![
                    class!(NSEvent),
                    keyEventWithType: kind,
                    location: CGPoint::new(0.0, 0.0),
                    modifierFlags: flags,
                    timestamp: 0.0f64,
                    windowNumber: window,
                    context: std::ptr::null::<AnyObject>(),
                    characters: &*typed,
                    charactersIgnoringModifiers: &*typed,
                    isARepeat: false,
                    keyCode: 6u16,
                ]
            })
            .to_vec()
    });
}

/// An ⌥-click at the page's (x, y); `height` is the page's, which fills the window.
#[tauri::command]
fn native_click(app: AppHandle, x: f64, y: f64, height: f64) {
    send(&app, move |window| {
        // Left mouse down (1), then up (2).
        [1usize, 2]
            .map(|kind| unsafe {
                msg_send![
                    class!(NSEvent),
                    mouseEventWithType: kind,
                    location: CGPoint::new(x, height - y),
                    modifierFlags: OPTION,
                    timestamp: 0.0f64,
                    windowNumber: window,
                    context: std::ptr::null::<AnyObject>(),
                    eventNumber: 0isize,
                    clickCount: 1isize,
                    pressure: 1.0f32,
                ]
            })
            .to_vec()
    });
}

#[tauri::command]
fn list(app: AppHandle, dir: PathBuf) -> Result<Vec<PathBuf>, String> {
    let dir = dir.canonicalize().map_err(|e| e.to_string())?;
    app.asset_protocol_scope()
        .allow_directory(&dir, false)
        .map_err(|e| e.to_string())?;
    let mut files: Vec<PathBuf> = fs::read_dir(&dir)
        .map_err(|e| e.to_string())?
        .filter_map(|entry| Some(entry.ok()?.path()))
        .filter(|path| path.extension().is_some_and(|x| x == "wav"))
        .collect();
    files.sort();
    Ok(files)
}

#[tauri::command]
fn log(line: String) {
    write_log(&line);
}

// async: off the main thread, which has to answer `with_webview`.
#[tauri::command]
async fn memory(app: AppHandle) -> String {
    measure(&app)
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            fs::create_dir_all(out())?;
            // WebKit holds back the page of a window that others cover: the unattended check
            // would stall.
            if let Some(window) = app.get_webview_window("main") {
                window.set_always_on_top(true)?;
            }
            let app = app.handle().clone();
            thread::spawn(move || {
                // A rise can be over in a few seconds: look often, write the highest every 5 s.
                for seconds in (5..).step_by(5) {
                    let mut highest = 0;
                    for _ in 0..25 {
                        thread::sleep(Duration::from_millis(200));
                        highest = highest.max(sample(&app).0);
                    }
                    write_log(&format!(
                        "mem {seconds} s: {}; highest webview + gpu {highest} MB",
                        measure(&app)
                    ));
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            config,
            list,
            log,
            memory,
            quit,
            activate,
            native_key,
            native_click
        ])
        .run(tauri::generate_context!())
        .expect("error while running the spike");
}
