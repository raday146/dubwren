//! Per-sample kernels of the mastering chain (SPEC.md §4.7.2): wow and flutter (a modulated
//! fractional delay) and gain drift. The engine runs both; the live preview runs wow and flutter
//! too (WASM), because the browser's own modulated delay is rough in the treble.

use std::f64::consts::TAU;

use crate::finite;
use crate::limiter::{interpolation, TAPS};

/// How far wow and flutter rates wander at `drift` 1.
const MAX_WANDER: f64 = 0.2;
/// The corner of the wander's noise: a few seconds from fast to slow.
const WANDER_HZ: f64 = 0.25;
/// The delay line holds the signal at this many times its rate: read between samples at its own
/// rate, treble turns rough as the delay moves.
const OVER: usize = 4;
/// The Kaiser window of the filters that fill in between the samples.
const BETA: f64 = 10.0;

/// Slow random movement in -1..1: white noise through a one-pole low-pass, scaled so that three
/// standard deviations reach 1, and clamped there. The same seed gives the same movement.
pub struct SmoothNoise {
    seed: u64,
    count: u64,
    pole: f64,
    scale: f64,
    y: f64,
}

impl SmoothNoise {
    pub fn new(sr: f64, cutoff_hz: f64, seed: u64) -> Self {
        let pole = libm::exp(-TAU * cutoff_hz.max(1e-6) / sr.max(1.0));
        // The standard deviation of uniform noise in -1..1 after the filter.
        let deviation = libm::sqrt((1.0 - pole) / (1.0 + pole) / 3.0);
        Self {
            seed,
            count: 0,
            pole,
            scale: 1.0 / (3.0 * deviation),
            y: 0.0,
        }
    }

    /// SplitMix64 of the sample's number: uniform in -1..1.
    fn white(&mut self) -> f64 {
        self.count += 1;
        let mut z = self
            .seed
            .wrapping_add(self.count.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^= z >> 31;
        let unit = (z >> 11) as f64 / (1_u64 << 53) as f64;
        2.0 * unit - 1.0
    }

    /// As after `frames` samples. The low-pass forgets: only the last ones decide it.
    pub fn seek(&mut self, frames: u64) {
        // 20 time constants of a one-pole: what is older is under a billionth of the range.
        let memory = libm::ceil(-20.0 / libm::log(self.pole)) as u64;
        self.count = frames.saturating_sub(memory);
        self.y = 0.0;
        while self.count < frames {
            self.sample();
        }
    }

    pub fn sample(&mut self) -> f64 {
        self.y = self.pole * self.y + (1.0 - self.pole) * self.white();
        (self.y * self.scale).clamp(-1.0, 1.0)
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct WowFlutterParams {
    pub wow_cents: f64,
    pub wow_hz: f64,
    pub flutter_cents: f64,
    pub flutter_hz: f64,
    /// 0..1: how far both rates wander.
    pub drift: f64,
    pub seed: u64,
}

/// A sine that moves the delay: `depth` samples at the phase `phase`.
struct Wobble {
    depth: f64,
    step: f64,
    phase: f64,
}

impl Wobble {
    /// The peak pitch deviation of a delay `A·sin(2πft)` is 2πfA, so `A` follows from the cents.
    fn new(sr: f64, cents: f64, hz: f64) -> Self {
        let step = TAU * hz.max(1e-6) / sr;
        Self {
            depth: (libm::pow(2.0, cents / 1200.0) - 1.0) / step,
            step,
            phase: 0.0,
        }
    }

    fn next(&mut self, rate: f64) -> f64 {
        let value = self.depth * libm::sin(self.phase);
        self.phase = (self.phase + self.step * rate) % TAU;
        value
    }
}

/// Wow and flutter: both channels read `latency() + wow(t) + flutter(t)` samples back, from the
/// signal at four times its rate, by cubic Lagrange interpolation. The output is `latency()`
/// samples late.
pub struct WowFlutter {
    wow: Wobble,
    flutter: Wobble,
    drift: f64,
    wander: SmoothNoise,
    base: usize,
    /// The filters for the points between two samples, `1..OVER` of the way.
    between: [[f64; TAPS]; OVER - 1],
    /// The last `TAPS` samples of each channel, written twice, so that they lie in a row.
    past: [[f64; 2 * TAPS]; 2],
    past_at: usize,
    /// The signal at `OVER` times the rate, `TAPS / 2` samples behind; `at` is where the next
    /// frame goes.
    ring: Vec<[f64; 2]>,
    at: usize,
}

impl WowFlutter {
    pub fn new(sr: f64, p: WowFlutterParams) -> Self {
        let sr = sr.max(1.0);
        let wow = Wobble::new(sr, p.wow_cents, p.wow_hz);
        let flutter = Wobble::new(sr, p.flutter_cents, p.flutter_hz);
        // Filling in between the samples takes `TAPS / 2` of them ahead of the shortest delay, and
        // the read one more.
        let base = libm::ceil(wow.depth + flutter.depth).max(0.0) as usize + TAPS / 2 + 1;
        Self {
            wow,
            flutter,
            drift: p.drift,
            wander: SmoothNoise::new(sr, WANDER_HZ, p.seed),
            base,
            between: std::array::from_fn(|p| interpolation((p + 1) as f64 / OVER as f64, BETA)),
            past: [[0.0; 2 * TAPS]; 2],
            past_at: 0,
            ring: vec![[0.0; 2]; OVER * (2 * base + 4)],
            at: 0,
        }
    }

    pub fn latency(&self) -> usize {
        self.base
    }

    /// Moves the sines and the wander to where they are after `frames` frames, so that a preview
    /// that starts in the middle of a song moves as the render of the whole song does. The audio
    /// in the delay line stays.
    ///
    /// ponytail: a wandering rate is a running sum, so with `drift` (only the sounds from before
    /// 2.0.0 and hand-set ones) this walks every frame; keep checkpoints if a seek is heard as a gap.
    pub fn seek(&mut self, frames: u64) {
        if self.drift == 0.0 {
            for w in [&mut self.wow, &mut self.flutter] {
                w.phase = (w.step * frames as f64) % TAU;
            }
        } else {
            // The sum of the rates, without the wrap of every step: it costs most of the walk.
            self.wander.seek(0);
            let mut wander = 0.0;
            for _ in 0..frames {
                wander += self.wander.sample();
            }
            let rates = frames as f64 + MAX_WANDER * self.drift * wander;
            for w in [&mut self.wow, &mut self.flutter] {
                w.phase = (w.step * rates) % TAU;
            }
        }
    }

    pub fn process(&mut self, l: f64, r: f64) -> (f64, f64) {
        let size = self.ring.len();
        for (past, x) in self.past.iter_mut().zip([finite(l), finite(r)]) {
            past[self.past_at] = x;
            past[self.past_at + TAPS] = x;
        }
        self.past_at = (self.past_at + 1) % TAPS;
        // The sample `TAPS / 2` back, and the points from it up to the next one.
        for p in 0..OVER {
            self.ring[self.at + p] = [0, 1].map(|c| {
                let row = &self.past[c][self.past_at..self.past_at + TAPS];
                match p {
                    0 => row[TAPS / 2 - 1],
                    _ => row
                        .iter()
                        .zip(&self.between[p - 1])
                        .map(|(x, tap)| x * tap)
                        .sum(),
                }
            });
        }
        self.at = (self.at + OVER) % size;
        let rate = 1.0 + MAX_WANDER * self.drift * self.wander.sample();
        let delay = self.base as f64 + self.wow.next(rate) + self.flutter.next(rate);
        // In the ring's frames, counted back from where the next one goes: `whole` of them back
        // plus `t` (0..1) forward.
        let back = OVER as f64 * (delay - (TAPS / 2 - 1) as f64);
        let whole = libm::ceil(back);
        let t = whole - back;
        let i = self.at + size - whole as usize;
        let weights = [
            -t * (t - 1.0) * (t - 2.0) / 6.0,
            (t + 1.0) * (t - 1.0) * (t - 2.0) / 2.0,
            -(t + 1.0) * t * (t - 2.0) / 2.0,
            (t + 1.0) * t * (t - 1.0) / 6.0,
        ];
        let mut out = [0.0; 2];
        for (k, w) in weights.iter().enumerate() {
            let frame = self.ring[(i + k - 1) % size];
            out[0] += w * frame[0];
            out[1] += w * frame[1];
        }
        (out[0], out[1])
    }

    /// Both planes in place (the shorter of the two sets the length).
    pub fn process_block(&mut self, l: &mut [f32], r: &mut [f32]) {
        for (l, r) in l.iter_mut().zip(r) {
            let (yl, yr) = self.process(f64::from(*l), f64::from(*r));
            (*l, *r) = (yl as f32, yr as f32);
        }
    }
}

/// Gain drift: slow random gain within ±`depth_db`, the same on both channels.
pub struct GainDrift {
    noise: SmoothNoise,
    depth_db: f64,
}

impl GainDrift {
    pub fn new(sr: f64, depth_db: f64, period_sec: f64, seed: u64) -> Self {
        Self {
            noise: SmoothNoise::new(sr, 1.0 / period_sec.max(0.001), seed),
            depth_db,
        }
    }

    /// As after `frames` frames.
    pub fn seek(&mut self, frames: u64) {
        self.noise.seek(frames);
    }

    /// Both planes in place (the shorter of the two sets the length).
    pub fn process_block(&mut self, l: &mut [f32], r: &mut [f32]) {
        for (l, r) in l.iter_mut().zip(r) {
            let gain = libm::pow(10.0, self.depth_db * self.noise.sample() / 20.0);
            *l = (finite(f64::from(*l)) * gain) as f32;
            *r = (finite(f64::from(*r)) * gain) as f32;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SR: f64 = 44_100.0;
    const VINTAGE: WowFlutterParams = WowFlutterParams {
        wow_cents: 5.0,
        wow_hz: 0.4,
        flutter_cents: 1.5,
        flutter_hz: 7.0,
        drift: 0.35,
        seed: 1,
    };

    fn sine(frames: usize) -> Vec<f32> {
        (0..frames)
            .map(|i| (0.5 * libm::sin(TAU * 440.0 * i as f64 / SR)) as f32)
            .collect()
    }

    #[test]
    fn smooth_noise_fills_its_range_slowly_and_repeats() {
        let values = |seed| -> Vec<f64> {
            let mut noise = SmoothNoise::new(1000.0, 0.5, seed);
            (0..600_000).map(|_| noise.sample()).collect()
        };
        let a = values(1);
        assert_eq!(a, values(1));
        assert_ne!(a, values(2));
        let top = a.iter().fold(0.0_f64, |m, v| m.max(v.abs()));
        assert!((0.7..=1.0).contains(&top), "{top}");
        let step = a
            .windows(2)
            .fold(0.0_f64, |m, w| m.max((w[1] - w[0]).abs()));
        assert!(step < 0.05, "{step}");
    }

    #[test]
    fn without_wow_or_flutter_it_is_a_plain_delay() {
        let still = WowFlutterParams {
            wow_cents: 0.0,
            flutter_cents: 0.0,
            ..VINTAGE
        };
        let mut kernel = WowFlutter::new(SR, still);
        let input = sine(1000);
        let (mut l, mut r) = (input.clone(), input.clone());
        kernel.process_block(&mut l, &mut r);
        let d = kernel.latency();
        assert_eq!(l[d..], input[..1000 - d]);
        assert_eq!(l, r);
    }

    #[test]
    fn block_size_does_not_change_the_output() {
        let input = sine(30_000);
        let run = |block: usize| {
            let mut wow = WowFlutter::new(SR, VINTAGE);
            let mut drift = GainDrift::new(SR, 0.3, 6.0, 2);
            let (mut l, mut r) = (input.clone(), input.clone());
            for (l, r) in l.chunks_mut(block).zip(r.chunks_mut(block)) {
                wow.process_block(l, r);
                drift.process_block(l, r);
            }
            l
        };
        let whole = run(30_000);
        for block in [1, 97, 4096] {
            assert_eq!(run(block), whole, "block {block}");
        }
    }

    #[test]
    fn after_a_seek_it_moves_as_if_it_had_run_from_the_start() {
        for drift in [0.0, 0.35] {
            let params = WowFlutterParams { drift, ..VINTAGE };
            let input = sine(60_000);
            let run = |seek: Option<usize>| {
                let mut wow = WowFlutter::new(SR, params);
                let mut gain = GainDrift::new(SR, 0.6, 0.05, 2);
                let from = seek.unwrap_or(0);
                if seek.is_some() {
                    // Forwards, then back: both have to land in the same place.
                    wow.seek(from as u64 + 1000);
                    wow.seek(from as u64);
                    gain.seek(from as u64);
                }
                let (mut l, mut r) = (input[from..].to_vec(), input[from..].to_vec());
                wow.process_block(&mut l, &mut r);
                gain.process_block(&mut l, &mut r);
                l
            };
            let (whole, late) = (run(None), run(Some(40_000)));
            // Past what the delay line had not heard yet.
            for (a, b) in whole[41_000..].iter().zip(&late[1000..]) {
                assert!((a - b).abs() < 1e-5, "drift {drift}: {a} {b}");
            }
        }
    }

    #[test]
    fn non_finite_input_is_silence() {
        let mut kernel = WowFlutter::new(SR, VINTAGE);
        let (mut l, mut r) = ([f32::NAN; 500], [f32::INFINITY; 500]);
        kernel.process_block(&mut l, &mut r);
        assert!(l.iter().chain(&r).all(|v| *v == 0.0));
    }
}
