//! How one combined prep job's 0..=100 splits over its stages (SPEC §4.8.2 "Progress weighting").
//!
//! With a separation: separation 85, derive 2, prep 13. Without one (cached): derive and prep
//! share the whole bar in the same 2:13 ratio. A preset with nothing to derive hands the derive
//! share to prep.

/// Percent of the bar each stage owns; always sums to 100.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Weights {
    pub separation: u32,
    pub derive: u32,
    pub prep: u32,
}

impl Weights {
    #[must_use]
    pub fn new(separation_runs: bool, has_derive: bool) -> Self {
        match (separation_runs, has_derive) {
            (true, true) => Self::of(85, 2, 13),
            (true, false) => Self::of(85, 0, 15),
            (false, true) => Self::of(0, 13, 87),
            (false, false) => Self::of(0, 0, 100),
        }
    }

    fn of(separation: u32, derive: u32, prep: u32) -> Self {
        Self {
            separation,
            derive,
            prep,
        }
    }

    /// Overall percent when the separation is `fraction` (0..=1) done.
    #[must_use]
    pub fn separation_pct(&self, fraction: f32) -> u32 {
        scale(0, self.separation, fraction)
    }

    #[must_use]
    pub fn derive_pct(&self, fraction: f32) -> u32 {
        scale(self.separation, self.derive, fraction)
    }

    #[must_use]
    pub fn prep_pct(&self, fraction: f32) -> u32 {
        scale(self.separation + self.derive, self.prep, fraction)
    }
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn scale(base: u32, weight: u32, fraction: f32) -> u32 {
    base + (weight as f32 * fraction.clamp(0.0, 1.0)).round() as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_split_adds_up_to_one_hundred() {
        for runs in [true, false] {
            for derive in [true, false] {
                let w = Weights::new(runs, derive);
                assert_eq!(w.separation + w.derive + w.prep, 100, "{runs} {derive}");
            }
        }
    }

    #[test]
    fn a_separating_job_is_85_2_13() {
        let w = Weights::new(true, true);
        assert_eq!((w.separation, w.derive, w.prep), (85, 2, 13));
        assert_eq!(w.separation_pct(1.0), 85);
        assert_eq!((w.derive_pct(0.0), w.derive_pct(1.0)), (85, 87));
        assert_eq!((w.prep_pct(0.0), w.prep_pct(1.0)), (87, 100));
    }

    #[test]
    fn a_cached_separation_leaves_derive_and_prep_the_whole_bar() {
        let w = Weights::new(false, true);
        assert_eq!(w.separation_pct(1.0), 0);
        assert_eq!((w.derive_pct(0.0), w.derive_pct(1.0)), (0, 13));
        assert_eq!((w.prep_pct(0.0), w.prep_pct(1.0)), (13, 100));
        assert_eq!(Weights::new(false, false).prep_pct(0.5), 50);
    }

    #[test]
    fn nothing_to_derive_gives_prep_the_derive_share() {
        let w = Weights::new(true, false);
        assert_eq!((w.prep_pct(0.0), w.prep_pct(1.0)), (85, 100));
    }

    #[test]
    fn fractions_outside_zero_to_one_are_clamped() {
        let w = Weights::new(false, false);
        assert_eq!((w.prep_pct(-1.0), w.prep_pct(7.0)), (0, 100));
    }
}
