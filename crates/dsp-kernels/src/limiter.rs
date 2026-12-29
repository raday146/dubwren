//! The true-peak limiter of the mastering chain (SPEC.md §4.7.2) and the true-peak detector it
//! shares with the verify pass. Only the engine runs them.

use std::collections::VecDeque;
use std::f64::consts::PI;

use crate::{coefficient, finite};

/// The first look is at four times the rate: the sample itself and three points between it and
/// the next one. Close to the limit a second look takes `FINE` points, because in the treble a peak
/// can lie up to 0.7 dB above the nearest of four.
const COARSE: usize = 4;
const FINE: usize = 16;
/// How near the first look must come for the second: 0.7 dB is a factor 0.92, with room to spare.
const NEAR: f64 = 0.85;
/// The Kaiser windows of the interpolation. Near half the sample rate every meter's filter reads a
/// little differently, so the second look takes the higher of two: one that is flat to 19 kHz, and
/// one like ffmpeg's `ebur128`, which finished songs are checked with.
const BETA: f64 = 6.0;
const BETA_FFMPEG: f64 = 9.0;
/// Samples the interpolation reads, half of them on each side.
pub(crate) const TAPS: usize = 32;
const LOOKAHEAD_MS: f64 = 1.5;

/// The modified Bessel function I0, for the Kaiser window.
fn bessel_i0(x: f64) -> f64 {
    let (mut sum, mut term, mut k) = (1.0, 1.0, 1.0);
    while term > sum * 1e-17 {
        term *= (x / (2.0 * k)) * (x / (2.0 * k));
        sum += term;
        k += 1.0;
    }
    sum
}

/// The interpolation filter for the point `t` (0..1) of the way from one sample to the next.
pub(crate) fn interpolation(t: f64, beta: f64) -> [f64; TAPS] {
    let half = (TAPS / 2) as f64;
    let mut taps = [0.0; TAPS];
    for (i, tap) in taps.iter_mut().enumerate() {
        let x = i as f64 - (half - 1.0 + t);
        let window = libm::sqrt((1.0 - (x / half) * (x / half)).max(0.0));
        *tap = libm::sin(PI * x) / (PI * x) * bessel_i0(beta * window);
    }
    let sum: f64 = taps.iter().sum();
    taps.map(|tap| tap / sum)
}

/// The highest level of a stereo signal, between the samples too (ITU-R BS.1770: at least 4x).
pub struct TruePeak {
    coarse: Vec<[f64; TAPS]>,
    fine: Vec<[f64; TAPS]>,
    /// The last `TAPS` samples of each channel, written twice, so that they always lie in a row.
    past: [[f64; 2 * TAPS]; 2],
    at: usize,
}

impl Default for TruePeak {
    fn default() -> Self {
        let filters = |points: usize, beta: f64| {
            (1..points).map(move |p| interpolation(p as f64 / points as f64, beta))
        };
        Self {
            coarse: filters(COARSE, BETA).collect(),
            fine: filters(FINE, BETA)
                .chain(filters(FINE, BETA_FFMPEG))
                .collect(),
            past: [[0.0; 2 * TAPS]; 2],
            at: 0,
        }
    }
}

/// Four sums side by side, which the compiler turns into vector instructions; the order of the
/// additions is fixed, so every CPU gets the same bits.
fn dot(a: &[f64], b: &[f64]) -> f64 {
    let mut sums = [0.0; 4];
    for (a, b) in a.as_chunks::<4>().0.iter().zip(b.as_chunks::<4>().0) {
        for lane in 0..4 {
            sums[lane] += a[lane] * b[lane];
        }
    }
    (sums[0] + sums[1]) + (sums[2] + sums[3])
}

impl TruePeak {
    /// The sample whose level `push` returns is this many samples old.
    pub const LATENCY: usize = TAPS / 2;

    /// Begins as if `frame` had been there all along, not silence.
    pub fn hold(&mut self, frame: [f64; 2]) {
        self.past = frame.map(|v| [v; 2 * TAPS]);
    }

    /// The next frame in; out comes the frame `LATENCY` samples back, and the highest level of
    /// both channels from it up to the frame after it: exact where it comes near `limit`, which is
    /// where it matters to the caller.
    pub fn push(&mut self, frame: [f64; 2], limit: f64) -> ([f64; 2], f64) {
        let mut out = [0.0; 2];
        let mut peak = 0.0_f64;
        for (c, past) in self.past.iter_mut().enumerate() {
            past[self.at] = frame[c];
            past[self.at + TAPS] = frame[c];
            let row = &past[self.at + 1..=self.at + TAPS];
            out[c] = row[TAPS / 2 - 1];
            peak = peak.max(out[c].abs());
            let look = |filters: &[[f64; TAPS]]| {
                filters
                    .iter()
                    .fold(0.0_f64, |top, taps| top.max(dot(taps, row).abs()))
            };
            let mut level = out[c].abs().max(look(&self.coarse));
            if level > NEAR * limit {
                level = level.max(look(&self.fine));
            }
            peak = peak.max(level);
        }
        self.at = (self.at + 1) % TAPS;
        (out, peak)
    }
}

/// Feed-forward peak limiter, stereo-linked. The gain a peak needs is held over the look-ahead,
/// recovers exponentially, and is averaged over the look-ahead, so it is down in time without a
/// step. The gain moves slowly next to the signal but it does move, which can lift a point
/// between two samples by a hair: the caller measures the result and runs it again if needed.
pub struct Limiter {
    ceiling: f64,
    release: f64,
    window: usize,
    detector: TruePeak,
    last_peak: f64,
    count: usize,
    /// Rising gains, each with the sample it belongs to: the front is the lowest in the window.
    lowest: VecDeque<(usize, f64)>,
    recovering: f64,
    /// The last `window` gains, and the frames that wait for theirs.
    gains: VecDeque<f64>,
    sum: f64,
    waiting: VecDeque<[f64; 2]>,
    /// The lowest gain so far.
    deepest: f64,
}

impl Limiter {
    pub fn new(sr: f64, ceiling_db: f64, release_ms: f64) -> Self {
        let window = (libm::round(sr.max(1.0) * LOOKAHEAD_MS / 1000.0) as usize).max(1);
        Self {
            ceiling: libm::pow(10.0, ceiling_db / 20.0),
            release: coefficient(sr, release_ms),
            window,
            detector: TruePeak::default(),
            last_peak: 0.0,
            count: 0,
            lowest: VecDeque::with_capacity(window + 1),
            recovering: 1.0,
            gains: VecDeque::from(vec![1.0; window]),
            sum: window as f64,
            waiting: VecDeque::from(vec![[0.0; 2]; window - 1]),
            deepest: 1.0,
        }
    }

    /// The output is this many samples late.
    pub fn latency(&self) -> usize {
        TruePeak::LATENCY + self.window - 1
    }

    /// The most it has turned the signal down, in dB (0 or more).
    pub fn reduction_db(&self) -> f64 {
        -20.0 * libm::log10(self.deepest)
    }

    pub fn process(&mut self, l: f64, r: f64) -> (f64, f64) {
        let (frame, peak) = self.detector.push([finite(l), finite(r)], self.ceiling);
        // A point between two samples counts for both of them.
        let around = peak.max(self.last_peak);
        self.last_peak = peak;
        let needed = if around > self.ceiling {
            self.ceiling / around
        } else {
            1.0
        };

        while self.lowest.back().is_some_and(|(_, gain)| *gain >= needed) {
            self.lowest.pop_back();
        }
        self.lowest.push_back((self.count, needed));
        if self.lowest[0].0 + self.window <= self.count {
            self.lowest.pop_front();
        }
        self.count += 1;

        let held = self.lowest[0].1;
        let released = held + (self.recovering - held) * self.release;
        self.recovering = held.min(released);

        self.sum += self.recovering - self.gains.pop_front().unwrap_or(1.0);
        self.gains.push_back(self.recovering);
        let gain = self.sum / self.window as f64;
        self.deepest = self.deepest.min(gain);

        self.waiting.push_back(frame);
        let [l, r] = self.waiting.pop_front().unwrap_or_default();
        (l * gain, r * gain)
    }

    /// Both planes in place (the shorter of the two sets the length).
    pub fn process_block(&mut self, l: &mut [f32], r: &mut [f32]) {
        for (l, r) in l.iter_mut().zip(r) {
            let (yl, yr) = self.process(f64::from(*l), f64::from(*r));
            (*l, *r) = (yl as f32, yr as f32);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SR: f64 = 44_100.0;

    fn sine(hz: f64, amp: f64, phase: f64, frames: usize) -> Vec<f32> {
        (0..frames)
            .map(|i| (amp * libm::sin(2.0 * PI * hz * i as f64 / SR + phase)) as f32)
            .collect()
    }

    fn true_peak(l: &[f32], r: &[f32]) -> f64 {
        let mut meter = TruePeak::default();
        let tail = [0.0_f32; TAPS];
        l.iter()
            .chain(&tail)
            .zip(r.iter().chain(&tail))
            .fold(0.0, |top, (l, r)| {
                meter.push([f64::from(*l), f64::from(*r)], top).1.max(top)
            })
    }

    #[test]
    fn it_sees_the_peak_between_the_samples() {
        // A quarter of the rate, 45 degrees off: every sample is 3 dB below the peak.
        let mut x = sine(SR / 4.0, 1.0, PI / 4.0, 4000);
        for (i, v) in x.iter_mut().enumerate() {
            *v *= (i as f32 / 1000.0).min(1.0).min((3999 - i) as f32 / 1000.0);
        }
        let quiet = vec![0.0; x.len()];
        let samples = x.iter().fold(0.0_f32, |m, v| m.max(v.abs()));
        assert!(samples < 0.708);
        assert!((true_peak(&x, &quiet) - 1.0).abs() < 0.005);
        assert!((true_peak(&quiet, &x) - 1.0).abs() < 0.005);
    }

    #[test]
    fn it_sees_a_treble_peak_that_four_points_miss() {
        // The peak sits an eighth of a sample from the nearest of four points.
        let hz = 18_000.0;
        let phase = PI / 2.0 - 2.0 * PI * hz / SR * (2000.0 + 0.125);
        let mut x = sine(hz, 1.0, phase, 4000);
        for (i, v) in x.iter_mut().enumerate() {
            let away = (i as f64 - 2000.0) / 12.0;
            *v *= libm::exp(-away * away) as f32;
        }
        let peak = true_peak(&x, &x);
        assert!((peak - 1.0).abs() < 0.01, "{peak}");
    }

    #[test]
    fn what_is_under_the_ceiling_only_comes_late() {
        let x = sine(997.0, 0.5, 0.0, 5000);
        let (mut l, mut r) = (x.clone(), x.clone());
        let mut limiter = Limiter::new(SR, -1.0, 100.0);
        limiter.process_block(&mut l, &mut r);
        let late = limiter.latency();
        assert_eq!(l[late..], x[..5000 - late]);
        assert_eq!(l, r);
        assert!(limiter.reduction_db().abs() < 1e-9);
    }

    #[test]
    fn a_burst_comes_down_to_the_ceiling_in_time_and_the_gain_recovers() {
        let mut x = sine(997.0, 0.25, 0.0, 66_150);
        for v in &mut x[10_000..12_000] {
            *v *= 12.0;
        }
        let (mut l, mut r) = (x.clone(), x.iter().map(|v| v / 2.0).collect::<Vec<f32>>());
        let mut limiter = Limiter::new(SR, -1.0, 100.0);
        limiter.process_block(&mut l, &mut r);
        let ceiling = libm::pow(10.0, -1.0 / 20.0);
        let peak = true_peak(&l, &r);
        assert!(peak < ceiling * 1.002 && peak > ceiling * 0.95, "{peak}");
        // Linked: the quieter channel gets the same gain.
        assert!(l.iter().zip(&r).all(|(l, r)| (l / 2.0 - r).abs() < 1e-6));
        // Untouched before the look-ahead, and back after ten time constants.
        let late = limiter.latency();
        let ratio = |i: usize| f64::from(l[i + late]) / f64::from(x[i]);
        assert_eq!(l[late..late + 9_900], x[..9_900]);
        assert!((ratio(60_005) - 1.0).abs() < 1e-3);
        assert!(ratio(12_100) < 0.5);
        // The burst of 3.0 had to come down to the ceiling, and its edges ring a little higher.
        let wanted = -20.0 * libm::log10(ceiling / 3.0);
        let most = limiter.reduction_db();
        assert!(
            most > wanted - 0.01 && most < wanted + 1.5,
            "{most} {wanted}"
        );
    }

    #[test]
    fn block_size_does_not_change_the_output() {
        let input = sine(3000.0, 1.7, 0.3, 20_000);
        let run = |block: usize| {
            let mut limiter = Limiter::new(SR, -1.0, 50.0);
            let (mut l, mut r) = (input.clone(), input.clone());
            for (l, r) in l.chunks_mut(block).zip(r.chunks_mut(block)) {
                limiter.process_block(l, r);
            }
            l
        };
        let whole = run(20_000);
        for block in [1, 97, 4096] {
            assert_eq!(run(block), whole, "block {block}");
        }
    }

    #[test]
    fn non_finite_input_is_silence() {
        let mut limiter = Limiter::new(SR, -1.0, 100.0);
        let (mut l, mut r) = ([f32::NAN; 500], [f32::INFINITY; 500]);
        limiter.process_block(&mut l, &mut r);
        assert!(l.iter().chain(&r).all(|v| *v == 0.0));
    }
}
