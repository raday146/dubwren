//! What to run: the request, the validated plan, its folder and `stemsKey` (§4.3). The splitting
//! model's own rules are its adapter's ([`crate::splitter`]).

use serde::Deserialize;

use crate::splitter;

/// Speed controls from the advanced drawer; `device: "cpu"` is the last step of the low-memory
/// retry. Anything unset keeps the splitter's own default.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Advanced {
    pub overlap: Option<f32>,
    pub shifts: Option<u32>,
    /// Whole seconds; the Hybrid Transformer models cap at 7.8.
    pub segment: Option<u32>,
    pub device: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub stem_count: u8,
    pub model: Option<String>,
    pub advanced: Option<Advanced>,
}

/// A request that passed validation.
#[derive(Debug, Clone, PartialEq)]
pub struct Plan {
    pub model: String,
    pub stems: &'static [&'static str],
    /// Progress bars the splitter prints per track (§4.3).
    pub expected_bars: u32,
    /// Every flag that changes the output, defaults spelled out (the cache key's flags).
    pub flags: String,
    pub overlap: Option<f32>,
    pub shifts: Option<u32>,
    pub segment: Option<u32>,
    pub cpu: bool,
}

/// # Errors
/// A user-facing message when the request cannot be run.
pub fn plan(request: &Request, binding_is_cpu: bool) -> Result<Plan, String> {
    splitter::active().plan(request, binding_is_cpu)
}

/// FNV-1a: a stable, dependency-free folder suffix (`stems/<model>-<flagsHash>/`).
#[must_use]
pub fn flags_hash(flags: &str) -> String {
    let hash = flags.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |h, b| {
        (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3)
    });
    format!("{:08x}", hash & 0xffff_ffff)
}

impl Plan {
    /// `htdemucs-1a2b3c4d`.
    #[must_use]
    pub fn folder_name(&self) -> String {
        format!("{}-{}", self.model, flags_hash(&self.flags))
    }

    /// `sha256(original) + model + demucsVersion + normalizedFlags` (§4.3).
    #[must_use]
    pub fn stems_key(&self, original_sha256: &str, demucs_version: &str) -> String {
        format!(
            "{original_sha256}|{}|{demucs_version}|{}",
            self.model, self.flags
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn req(stem_count: u8, advanced: Option<Advanced>) -> Request {
        Request {
            stem_count,
            model: None,
            advanced,
        }
    }

    #[test]
    fn four_stems_is_htdemucs_with_one_bar() {
        let p = plan(&req(4, None), false).unwrap();
        assert_eq!(
            (p.model.as_str(), p.stems.len(), p.expected_bars),
            ("htdemucs", 4, 1)
        );
    }

    #[test]
    fn bags_and_shifts_multiply_the_bars() {
        let ft = Request {
            model: Some("htdemucs_ft".into()),
            ..req(4, None)
        };
        assert_eq!(plan(&ft, false).unwrap().expected_bars, 4);
        let shifted = Advanced {
            shifts: Some(3),
            ..Advanced::default()
        };
        assert_eq!(
            plan(&req(4, Some(shifted.clone())), false)
                .unwrap()
                .expected_bars,
            3
        );
        let both = Request {
            model: Some("htdemucs_ft".into()),
            ..req(4, Some(shifted))
        };
        assert_eq!(plan(&both, false).unwrap().expected_bars, 12);
    }

    #[test]
    fn six_stems_cannot_be_started() {
        assert!(plan(&req(6, None), false).is_err());
        let six = Request {
            model: Some("htdemucs_6s".into()),
            ..req(6, None)
        };
        assert!(plan(&six, false).is_err());
    }

    #[test]
    fn rejects_what_demucs_would_reject() {
        assert!(plan(&req(5, None), false).is_err());
        let bad_segment = Advanced {
            segment: Some(8),
            ..Advanced::default()
        };
        assert!(plan(&req(4, Some(bad_segment)), false).is_err());
        let bad_overlap = Advanced {
            overlap: Some(1.0),
            ..Advanced::default()
        };
        assert!(plan(&req(4, Some(bad_overlap)), false).is_err());
        let bad_model = Request {
            model: Some("evil; rm".into()),
            ..req(4, None)
        };
        assert!(plan(&bad_model, false).is_err());
    }

    #[test]
    fn defaults_spelled_out_hash_the_same_as_defaults_omitted() {
        let explicit = Advanced {
            overlap: Some(0.25),
            shifts: Some(0),
            ..Advanced::default()
        };
        let a = plan(&req(4, None), false).unwrap();
        let b = plan(&req(4, Some(explicit)), false).unwrap();
        assert_eq!(a.folder_name(), b.folder_name());
        let other = Advanced {
            shifts: Some(2),
            ..Advanced::default()
        };
        assert_ne!(
            a.folder_name(),
            plan(&req(4, Some(other)), false).unwrap().folder_name()
        );
    }

    #[test]
    fn key_covers_source_model_version_and_flags() {
        let p = plan(&req(4, None), false).unwrap();
        let k = p.stems_key("abc", "4.1.0");
        assert_ne!(k, p.stems_key("abd", "4.1.0"));
        assert_ne!(k, p.stems_key("abc", "4.1.1"));
        assert!(k.contains("htdemucs") && k.contains("clip-mode=none"));
    }

    #[test]
    fn argv_has_spike_s2_flags_and_omits_device_on_mps() {
        let p = plan(&req(4, None), false).unwrap();
        let args = splitter::active().split_args(
            &p,
            Path::new("/o"),
            Path::new("/p/source/source.44k1.wav"),
        );
        let joined = args.join(" ");
        assert!(joined.starts_with("-m demucs.separate -n htdemucs --float32 --clip-mode none"));
        assert!(!args.contains(&"-d".to_owned()));
        assert_eq!(args.last().unwrap(), "/p/source/source.44k1.wav");
    }

    #[test]
    fn cpu_binding_or_retry_passes_d_cpu_and_segment() {
        let retry = Advanced {
            segment: Some(7),
            device: Some("cpu".into()),
            ..Advanced::default()
        };
        let p = plan(&req(4, Some(retry)), false).unwrap();
        let joined = splitter::active()
            .split_args(&p, Path::new("/o"), Path::new("/i.wav"))
            .join(" ");
        assert!(joined.contains("-d cpu") && joined.contains("--segment 7"));
        assert!(plan(&req(4, None), true).unwrap().cpu);
    }

    // Demucs's own default is 1 shift, at a random offset: the same source would come out
    // different each time, under a cache key that says `shifts=0` (§4.3).
    #[test]
    fn shifts_are_always_spelled_out_so_demucs_never_shifts_by_default() {
        let p = plan(&req(4, None), false).unwrap();
        let args = splitter::active().split_args(&p, Path::new("/out"), Path::new("/in.wav"));
        assert!(args.windows(2).any(|w| w == ["--shifts", "0"]), "{args:?}");
    }
}
