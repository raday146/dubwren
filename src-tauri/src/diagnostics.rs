//! "Copy diagnostics" (SPEC §5.5): the screen's report plus the engine log, with the home folder
//! written as `~` (§8).

use std::path::Path;

/// How much of the engine log goes along.
const LOG_LINES: usize = 200;

fn bundle(report: &str, log: Option<&Path>, home: Option<&str>) -> String {
    let mut text = report.to_owned();
    // The log rotates, so reading all of it stays small.
    if let Some(bytes) = log.and_then(|path| std::fs::read(path).ok()) {
        let log = String::from_utf8_lossy(&bytes);
        let lines: Vec<&str> = log.lines().collect();
        let tail = lines[lines.len().saturating_sub(LOG_LINES)..].join("\n");
        text = format!("{text}\n--- engine.log ---\n{tail}");
    }
    match home.map(|h| h.trim_end_matches('/')) {
        Some(home) if !home.is_empty() => text.replace(home, "~"),
        _ => text,
    }
}

#[tauri::command]
pub async fn diagnostics_bundle(report: String) -> String {
    let home = std::env::var("HOME").ok();
    bundle(
        &report,
        crate::engine_log_path().as_deref(),
        home.as_deref(),
    )
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::testutil::Tmp;

    #[test]
    fn the_report_and_the_log_tail_with_the_home_folder_as_a_tilde() {
        let tmp = Tmp::new("diagnostics");
        let home = tmp.0.display().to_string();
        let log = tmp.0.join("engine.log");
        let lines: String = (0..=LOG_LINES)
            .map(|n| format!("line {n} {home}/x\n"))
            .collect();
        fs::write(&log, lines).unwrap();

        let report = format!("{{\"details\": \"{home}/demucs-env\"}}");
        let out = bundle(&report, Some(&log), Some(&format!("{home}/")));

        assert!(!out.contains(&home), "{out}");
        assert!(
            out.starts_with("{\"details\": \"~/demucs-env\"}\n"),
            "{out}"
        );
        assert!(out.contains("--- engine.log ---\nline 1 ~/x\n"), "{out}");
        assert!(out.ends_with(&format!("line {LOG_LINES} ~/x")), "{out}");
    }

    #[test]
    fn the_report_alone_when_there_is_no_log() {
        let tmp = Tmp::new("diagnostics");
        let gone = tmp.0.join("engine.log");
        assert_eq!(bundle("{}", Some(&gone), None), "{}");
        assert_eq!(bundle("{}", None, Some("/")), "{}");
    }
}
