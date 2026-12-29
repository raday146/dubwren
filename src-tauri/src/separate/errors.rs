//! Separation failures, `E_SEP_*` codes (§4.3). Messages are placeholders for the copy deck.

use serde::Serialize;

/// How many stderr lines "Details" shows.
pub const TAIL_LINES: usize = 20;

pub const CANCELLED: &str = "E_JOB_CANCELLED";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SepError {
    pub code: &'static str,
    pub message: String,
    pub retryable: bool,
    pub details: Option<String>,
}

impl SepError {
    #[must_use]
    pub fn new(code: &'static str, message: impl Into<String>, retryable: bool) -> Self {
        Self {
            code,
            message: message.into(),
            retryable,
            details: None,
        }
    }

    #[must_use]
    pub fn with_details(mut self, tail: &[String]) -> Self {
        self.details = Some(tail.join("\n"));
        self
    }
}

#[must_use]
pub fn cancelled() -> SepError {
    SepError::new(CANCELLED, "Separation cancelled.", true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::splitter;

    fn classify(tail: &[String], killed: bool) -> SepError {
        splitter::active().classify(tail, killed)
    }

    fn lines(s: &str) -> Vec<String> {
        s.lines().map(String::from).collect()
    }

    #[test]
    fn mps_oom_maps_to_oom_and_is_retryable() {
        let e = classify(
            &lines("RuntimeError: MPS backend out of memory (MPS allocated: 9 GB)"),
            false,
        );
        assert_eq!((e.code, e.retryable), ("E_SEP_OOM", true));
    }

    #[test]
    fn a_silent_sigkill_is_treated_as_oom() {
        assert_eq!(classify(&[], true).code, "E_SEP_OOM");
    }

    #[test]
    fn the_real_decode_failure_maps_to_decode() {
        let e = classify(
            &lines(
                "demucs.api.LoadAudioError: When trying to load using sphn\nFFmpeg could not read the file.",
            ),
            false,
        );
        assert_eq!((e.code, e.retryable), ("E_SEP_DECODE", false));
    }

    #[test]
    fn unknown_errors_carry_the_tail_as_details() {
        let e = classify(&lines("Traceback\nValueError: weird"), false);
        assert_eq!(e.code, "E_SEP_FAILED");
        assert_eq!(e.details.as_deref(), Some("Traceback\nValueError: weird"));
    }
}
