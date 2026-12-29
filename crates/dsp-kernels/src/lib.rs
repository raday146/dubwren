//! Per-sample DSP kernels of SPEC.md §4.8.13: the envelope follower and the glue compressor. One
//! source for the AudioWorklet (WASM, `wasm.rs`), the engine (PyO3, `py.rs`) and `cargo test`.
//! The mastering chain's (§4.7.2, `master.rs` and `limiter.rs`) are for the engine; wow and flutter
//! is also the live preview's (§4.7.3).
//!
//! State is f64, output f32. Every transcendental call goes through the `libm` crate, which is the
//! same code on every OS and CPU, so the three builds agree bit for bit (Spike S6).

pub mod limiter;
pub mod master;
#[cfg(feature = "py")]
mod py;
#[cfg(target_arch = "wasm32")]
mod wasm;

/// One-pole smoothing coefficient for a time constant of `ms` milliseconds. The one place the
/// constructors' `sr` and time constants pass through (all three builds): a rate under 1 Hz or a
/// time constant under a microsecond (or NaN) is clamped, so the result is always in [0, 1).
fn coefficient(sr: f64, ms: f64) -> f64 {
    let (sr, ms) = (sr.max(1.0), ms.max(0.001));
    libm::exp(-1.0 / (sr * ms / 1000.0))
}

/// Non-finite input counts as silence, so it cannot poison the state.
fn finite(x: f64) -> f64 {
    if x.is_finite() {
        x
    } else {
        0.0
    }
}

/// Peak envelope follower with separate attack and release time constants.
pub struct Follower {
    attack: f64,
    release: f64,
    env: f64,
}

impl Follower {
    pub fn new(sr: f64, attack_ms: f64, release_ms: f64) -> Self {
        Self {
            attack: coefficient(sr, attack_ms),
            release: coefficient(sr, release_ms),
            env: 0.0,
        }
    }

    pub fn process(&mut self, x: f64) -> f64 {
        let level = finite(x).abs();
        let a = if level > self.env {
            self.attack
        } else {
            self.release
        };
        self.env = a * self.env + (1.0 - a) * level;
        self.env
    }

    /// The envelope of `input`, as f32, written to `out` (the shorter of the two sets the length).
    pub fn process_block(&mut self, input: &[f32], out: &mut [f32]) {
        for (x, y) in input.iter().zip(out) {
            *y = self.process(f64::from(*x)) as f32;
        }
    }
}

/// Glue compressor parameters (§4.8.13). The default is the middle of the ranges.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct GlueParams {
    pub threshold_db: f64,
    pub ratio: f64,
    pub knee_db: f64,
    pub attack_ms: f64,
    pub release_ms: f64,
    pub makeup_db: f64,
}

impl Default for GlueParams {
    fn default() -> Self {
        Self {
            threshold_db: -20.0,
            ratio: 2.0,
            knee_db: 6.0,
            attack_ms: 20.0,
            release_ms: 200.0,
            makeup_db: 0.0,
        }
    }
}

/// Glue compressor: feed-forward, stereo-linked on `max(|L|, |R|)`, log-domain soft-knee gain
/// computer, smooth branching attack/release (Giannoulis, Massberg, Reiss 2012), no look-ahead.
pub struct Glue {
    threshold_db: f64,
    ratio: f64,
    knee_db: f64,
    attack: f64,
    release: f64,
    makeup_db: f64,
    reduction_db: f64,
}

impl Glue {
    pub fn new(sr: f64, p: GlueParams) -> Self {
        Self {
            threshold_db: p.threshold_db,
            ratio: p.ratio,
            knee_db: p.knee_db,
            attack: coefficient(sr, p.attack_ms),
            release: coefficient(sr, p.release_ms),
            makeup_db: p.makeup_db,
            reduction_db: 0.0,
        }
    }

    /// Takes new parameters and keeps the reduction where it is, so a knob moved while playing
    /// glides on from the sound that is playing (a fresh `Glue` would start from no reduction).
    pub fn set_params(&mut self, sr: f64, p: GlueParams) {
        *self = Self {
            reduction_db: self.reduction_db,
            ..Self::new(sr, p)
        };
    }

    pub fn process(&mut self, l: f64, r: f64) -> (f64, f64) {
        let (l, r) = (finite(l), finite(r));
        let level = l.abs().max(r.abs()).max(1e-12);
        let x = 20.0 * libm::log10(level);
        let over = x - self.threshold_db;
        let y = if 2.0 * over < -self.knee_db {
            x
        } else if self.knee_db > 0.0 && 2.0 * over.abs() <= self.knee_db {
            let soft = over + self.knee_db / 2.0;
            x + (1.0 / self.ratio - 1.0) * soft * soft / (2.0 * self.knee_db)
        } else {
            self.threshold_db + over / self.ratio
        };
        let wanted = x - y;
        let a = if wanted > self.reduction_db {
            self.attack
        } else {
            self.release
        };
        self.reduction_db = a * self.reduction_db + (1.0 - a) * wanted;
        let gain = libm::pow(10.0, (self.makeup_db - self.reduction_db) / 20.0);
        (l * gain, r * gain)
    }

    /// Compresses both planes in place (the shorter of the two sets the length).
    pub fn process_block(&mut self, l: &mut [f32], r: &mut [f32]) {
        for (l, r) in l.iter_mut().zip(r) {
            let (gl, gr) = self.process(f64::from(*l), f64::from(*r));
            (*l, *r) = (gl as f32, gr as f32);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A unit step reaches 1 - 1/e after one attack time constant (and not before).
    #[test]
    fn follower_attack_reaches_63_percent_after_one_time_constant() {
        let sr = 48_000.0;
        let mut follower = Follower::new(sr, 2.0, 120.0);
        let samples = 96; // 2 ms at 48 kHz
        let mut env = 0.0;
        for _ in 0..samples {
            env = follower.process(1.0);
        }
        assert!((env - 0.632_120_558_828_557_7).abs() < 1e-12, "{env}");
    }

    /// After the step ends, the envelope falls to 1/e of its value after one release time constant.
    #[test]
    fn follower_release_falls_to_37_percent_after_one_time_constant() {
        let mut follower = Follower::new(48_000.0, 2.0, 120.0);
        let mut peak = 0.0;
        for _ in 0..48_000 {
            peak = follower.process(1.0);
        }
        let mut env = peak;
        for _ in 0..5_760 {
            // 120 ms at 48 kHz
            env = follower.process(0.0);
        }
        assert!((env / peak - 0.367_879_441_171_442_3).abs() < 1e-9, "{env}");
    }

    /// State is f64: a step then silence matches the closed form to 1e-13 relative. An f32 state
    /// (about 1e-7) would miss by orders of magnitude.
    #[test]
    fn follower_state_is_f64() {
        let (a, r) = (coefficient(44_100.0, 2.0), coefficient(44_100.0, 120.0));
        let mut follower = Follower::new(44_100.0, 2.0, 120.0);
        for _ in 0..1_000 {
            follower.process(1.0);
        }
        let mut env = 0.0;
        for _ in 0..30_000 {
            env = follower.process(0.0);
        }
        let expected = (1.0 - a.powi(1_000)) * r.powi(30_000);
        assert!(
            ((env - expected) / expected).abs() < 1e-13,
            "{env} {expected}"
        );
    }

    fn settle(glue: &mut Glue, l: f64, r: f64) -> (f64, f64) {
        let mut out = (0.0, 0.0);
        for _ in 0..200_000 {
            out = glue.process(l, r);
        }
        out
    }

    fn db(x: f64) -> f64 {
        20.0 * x.log10()
    }

    /// Static gain curve at the defaults (threshold -20 dB, ratio 2, knee 6 dB): hand-worked values.
    /// -40 dB is under the knee (no reduction); -20 dB sits in the knee (0.375 dB); -17 dB is the
    /// knee's top edge, where the curve meets the line (1.5 dB); 0 dB is -10 dB out (10 dB).
    #[test]
    fn glue_static_gain_curve() {
        for (level_db, reduction_db) in [(-40.0, 0.0), (-20.0, 0.375), (-17.0, 1.5), (0.0, 10.0)] {
            let mut glue = Glue::new(44_100.0, GlueParams::default());
            let x = libm::pow(10.0, level_db / 20.0);
            let (l, _) = settle(&mut glue, x, x);
            assert!(
                (db(l / x) + reduction_db).abs() < 1e-6,
                "{level_db} dB: {}",
                db(l / x)
            );
        }
    }

    /// After the level drops, the reduction falls to 1/e of what it was after one release time
    /// constant (200 ms by default), and the attack and release meet at the same value.
    #[test]
    fn glue_release_time_constant() {
        let mut glue = Glue::new(48_000.0, GlueParams::default());
        let mut out = (0.0, 0.0);
        for _ in 0..48_000 {
            out = glue.process(1.0, 1.0);
        }
        let settled = -db(out.0);
        assert!((settled - 10.0).abs() < 1e-3, "{settled}");
        for _ in 0..9_600 {
            // 200 ms at 48 kHz, at -40 dB: no reduction wanted
            out = glue.process(0.01, 0.01);
        }
        let reduction = -db(out.0 / 0.01);
        assert!(
            (reduction / settled - 0.367_879_441_171_442_3).abs() < 1e-6,
            "{reduction}"
        );
    }

    /// New parameters keep the reduction: the next sample moves on from where it was, not from 0.
    #[test]
    fn set_params_keeps_the_reduction() {
        let mut glue = Glue::new(44_100.0, GlueParams::default());
        let before = settle(&mut glue, 1.0, 1.0);
        glue.set_params(
            44_100.0,
            GlueParams {
                ratio: 4.0,
                ..GlueParams::default()
            },
        );
        let after = glue.process(1.0, 1.0);
        // One attack step toward 15 dB from 10 dB: still about 10 dB, nowhere near 0 or 15.
        assert!(
            (db(before.0) - db(after.0)).abs() < 0.01,
            "{before:?} {after:?}"
        );
    }

    /// Makeup adds to the gain after the reduction.
    #[test]
    fn glue_makeup_is_added() {
        let params = GlueParams {
            makeup_db: 3.0,
            ..GlueParams::default()
        };
        let mut glue = Glue::new(44_100.0, params);
        let (l, _) = settle(&mut glue, 0.01, 0.01); // -40 dB: no reduction
        assert!((db(l / 0.01) - 3.0).abs() < 1e-9);
    }

    /// Stereo-linked on max(|L|, |R|): a quiet right channel gets the gain the loud left one sets.
    #[test]
    fn glue_is_stereo_linked() {
        let mut glue = Glue::new(44_100.0, GlueParams::default());
        let (l, r) = settle(&mut glue, 1.0, 0.01);
        assert!((l - 1.0 * (r / 0.01)).abs() < 1e-12);
        assert!(l < 0.4); // 10 dB of reduction
    }

    /// Reduction follows the attack time constant: 20 ms to 63 % of the way to the target 10 dB.
    #[test]
    fn glue_attack_time_constant() {
        let mut glue = Glue::new(48_000.0, GlueParams::default());
        let mut out = (0.0, 0.0);
        for _ in 0..960 {
            out = glue.process(1.0, 1.0);
        }
        let reduction = -db(out.0);
        assert!(
            (reduction - 10.0 * 0.632_120_558_828_557_7).abs() < 1e-9,
            "{reduction}"
        );
    }

    /// 128-frame blocks, odd blocks and one call give the same bits: state carries over exactly.
    #[test]
    fn block_size_does_not_change_the_output() {
        let input: Vec<f32> = (0..30_000)
            .map(|i| (0.9 * (0.0003 * f64::from(i)).sin() * (0.00002 * f64::from(i)).cos()) as f32)
            .collect();
        let whole = {
            let mut glue = Glue::new(44_100.0, GlueParams::default());
            let (mut l, mut r) = (input.clone(), input.clone());
            glue.process_block(&mut l, &mut r);
            l
        };
        for block in [128usize, 1, 97] {
            let mut glue = Glue::new(44_100.0, GlueParams::default());
            let (mut l, mut r) = (input.clone(), input.clone());
            for (cl, cr) in l.chunks_mut(block).zip(r.chunks_mut(block)) {
                glue.process_block(cl, cr);
            }
            assert!(
                l.iter()
                    .zip(&whole)
                    .all(|(a, b)| a.to_bits() == b.to_bits()),
                "block {block}"
            );
        }
    }

    /// A hard knee (0 dB) with the level exactly at the threshold is a finite gain of 1, not 0/0.
    #[test]
    fn glue_hard_knee_at_the_threshold_is_not_nan() {
        let params = GlueParams {
            knee_db: 0.0,
            ..GlueParams::default()
        };
        let mut glue = Glue::new(44_100.0, params);
        let at_threshold = libm::pow(10.0, params.threshold_db / 20.0);
        let (l, r) = settle(&mut glue, at_threshold, at_threshold);
        assert!((l - at_threshold).abs() < 1e-12 && (r - at_threshold).abs() < 1e-12);
        // And the compressor still works afterwards.
        let (l, _) = settle(&mut glue, 1.0, 1.0);
        assert!((db(l) + 10.0).abs() < 1e-6, "{}", db(l));
    }

    /// A NaN or infinite sample counts as silence and leaves no trace in the state.
    #[test]
    fn non_finite_input_is_treated_as_silence() {
        let bad = [f64::NAN, f64::INFINITY, f64::NEG_INFINITY];
        for x in bad {
            let mut follower = Follower::new(44_100.0, 2.0, 120.0);
            follower.process(0.5);
            let mut clean = Follower::new(44_100.0, 2.0, 120.0);
            clean.process(0.5);
            assert_eq!(follower.process(x), clean.process(0.0));
            assert_eq!(follower.process(0.25), clean.process(0.25));

            let mut glue = Glue::new(44_100.0, GlueParams::default());
            let mut clean = Glue::new(44_100.0, GlueParams::default());
            glue.process(1.0, 1.0);
            clean.process(1.0, 1.0);
            assert_eq!(glue.process(x, 0.5), clean.process(0.0, 0.5));
            assert_eq!(glue.process(0.5, 0.5), clean.process(0.5, 0.5));
        }
    }

    /// Non-positive, zero or NaN rates and time constants give a coefficient in [0, 1), never NaN.
    #[test]
    fn bad_constructor_parameters_keep_the_state_finite() {
        for (sr, ms) in [
            (0.0, 20.0),
            (-44_100.0, 20.0),
            (44_100.0, 0.0),
            (44_100.0, -5.0),
        ] {
            let c = coefficient(sr, ms);
            assert!((0.0..1.0).contains(&c), "sr {sr} ms {ms}: {c}");
        }
        assert!((0.0..1.0).contains(&coefficient(f64::NAN, f64::NAN)));
        let params = GlueParams {
            attack_ms: 0.0,
            release_ms: -1.0,
            ..GlueParams::default()
        };
        let mut glue = Glue::new(0.0, params);
        let mut follower = Follower::new(-1.0, 0.0, -3.0);
        for _ in 0..1_000 {
            let (l, _) = glue.process(1.0, 1.0);
            assert!(l.is_finite() && follower.process(1.0).is_finite());
        }
    }
}
