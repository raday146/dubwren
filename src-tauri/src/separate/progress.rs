//! Demucs progress: tqdm bars on stderr, `\r`-separated (§4.3). One bar per bag model and per
//! shift, so overall progress = `(completedBars + current/100) / expectedBars`.

use std::time::{Duration, Instant};

/// Progress events reach the UI at most this often (10 Hz).
pub const MIN_EMIT_INTERVAL: Duration = Duration::from_millis(100);

/// The `NN` of the first `NN%|` in a tqdm line.
#[must_use]
pub fn parse_pct(line: &str) -> Option<u32> {
    let end = line.find("%|")?;
    let digits: String = line[..end]
        .chars()
        .rev()
        .take_while(char::is_ascii_digit)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    digits.parse::<u32>().ok().map(|p| p.min(100))
}

/// Splits a byte stream into lines on `\r` and `\n` (tqdm redraws with `\r`).
#[derive(Default)]
pub struct LineSplitter {
    buf: Vec<u8>,
}

impl LineSplitter {
    pub fn push(&mut self, bytes: &[u8]) -> Vec<String> {
        let mut lines = Vec::new();
        for &b in bytes {
            if b == b'\r' || b == b'\n' {
                if !self.buf.is_empty() {
                    lines.push(String::from_utf8_lossy(&self.buf).into_owned());
                    self.buf.clear();
                }
            } else {
                self.buf.push(b);
            }
        }
        lines
    }

    pub fn finish(&mut self) -> Option<String> {
        (!self.buf.is_empty())
            .then(|| String::from_utf8_lossy(&std::mem::take(&mut self.buf)).into_owned())
    }
}

/// Folds consecutive bars into one 0..=1 fraction.
pub struct BarTracker {
    expected: u32,
    completed: u32,
    current: u32,
}

impl BarTracker {
    #[must_use]
    pub fn new(expected_bars: u32) -> Self {
        Self {
            expected: expected_bars.max(1),
            completed: 0,
            current: 0,
        }
    }

    /// Feed one bar percentage; a drop means the previous bar finished and a new one began.
    pub fn feed(&mut self, pct: u32) -> f32 {
        if pct < self.current {
            self.completed += 1;
        }
        self.current = pct;
        self.fraction()
    }

    #[must_use]
    #[allow(clippy::cast_precision_loss)]
    pub fn fraction(&self) -> f32 {
        ((self.completed as f32 + self.current as f32 / 100.0) / self.expected as f32).min(1.0)
    }
}

/// Rate limiter: at most one event per `MIN_EMIT_INTERVAL`, and none when the value is unchanged.
#[derive(Default)]
pub struct Throttle {
    last: Option<(Instant, u32)>,
}

impl Throttle {
    pub fn admit(&mut self, now: Instant, pct: u32) -> bool {
        match self.last {
            Some((_, prev)) if prev == pct => false,
            Some((at, _)) if now.duration_since(at) < MIN_EMIT_INTERVAL => false,
            _ => {
                self.last = Some((now, pct));
                true
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const REAL: &str =
        " 25%|██████████████████▌          | 5.85/23.4 [00:02<00:08,  2.04seconds/s]";

    #[test]
    fn reads_the_percentage_of_a_real_tqdm_line() {
        assert_eq!(parse_pct(REAL), Some(25));
        assert_eq!(parse_pct("100%|████| 23.4/23.4 [00:08<00:00]"), Some(100));
        assert_eq!(parse_pct("  0%|        | 0.0/23.4"), Some(0));
        assert_eq!(parse_pct("Separating track c20.wav"), None);
        assert_eq!(parse_pct("%|x"), None);
    }

    #[test]
    fn splits_on_carriage_returns_across_chunks() {
        let mut s = LineSplitter::default();
        assert_eq!(s.push(b"  0%|a\r 25%"), vec!["  0%|a"]);
        assert_eq!(s.push(b"|b\r\n\nlast"), vec![" 25%|b"]);
        assert_eq!(s.finish().as_deref(), Some("last"));
    }

    #[test]
    fn bars_chain_into_one_fraction() {
        let mut t = BarTracker::new(2);
        assert!((t.feed(50) - 0.25).abs() < 1e-6);
        t.feed(100);
        t.feed(100); // tqdm prints the closing bar twice
        assert!((t.fraction() - 0.5).abs() < 1e-6);
        assert!((t.feed(0) - 0.5).abs() < 1e-6);
        assert!((t.feed(50) - 0.75).abs() < 1e-6);
        assert!((t.feed(100) - 1.0).abs() < 1e-6);
    }

    #[test]
    fn extra_bars_never_exceed_one() {
        let mut t = BarTracker::new(1);
        t.feed(100);
        assert!((t.feed(30) - 1.0).abs() < 1e-6);
    }

    #[test]
    fn throttle_caps_at_10_hz_and_skips_repeats() {
        let mut th = Throttle::default();
        let t0 = Instant::now();
        assert!(th.admit(t0, 1));
        assert!(!th.admit(t0 + Duration::from_millis(50), 2));
        assert!(!th.admit(t0 + Duration::from_millis(150), 1));
        assert!(th.admit(t0 + Duration::from_millis(150), 3));
        let admitted = (0..1000_u32)
            .filter(|i| th.admit(t0 + Duration::from_millis(200 + u64::from(*i)), 10 + *i))
            .count();
        assert!(admitted <= 10 * 10 + 1, "1 s of ticks admitted {admitted}");
    }
}
