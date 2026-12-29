//! The WASM build for the AudioWorklet: a C interface over handles. A handle owns its audio planes
//! in WASM memory; the worklet copies a quantum in, calls `process` and copies the result out.
//! State carries across calls, so any block size up to `max_frames` gives the same bits.

use crate::master::{GainDrift, WowFlutter, WowFlutterParams};
use crate::{Follower, Glue, GlueParams};

/// Planes of `max_frames` f32 each, back to back.
struct Planes {
    data: Vec<f32>,
    max_frames: usize,
}

impl Planes {
    fn new(planes: usize, max_frames: u32) -> Self {
        let max_frames = (max_frames as usize).max(1); // 0 would leave a dangling plane pointer
        Self {
            data: vec![0.0; planes * max_frames],
            max_frames,
        }
    }
}

pub struct FollowerHandle {
    follower: Follower,
    planes: Planes, // input, envelope
}

pub struct GlueHandle {
    glue: Glue,
    planes: Planes, // left, right (processed in place)
}

pub struct DriftHandle {
    drift: GainDrift,
    planes: Planes, // left, right (processed in place)
}

pub struct WowHandle {
    wow: WowFlutter,
    planes: Planes, // left, right (processed in place)
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn wow_new(
    sr: f64,
    wow_cents: f64,
    wow_hz: f64,
    flutter_cents: f64,
    flutter_hz: f64,
    drift: f64,
    seed: u32,
    max_frames: u32,
) -> *mut WowHandle {
    let params = WowFlutterParams {
        wow_cents,
        wow_hz,
        flutter_cents,
        flutter_hz,
        drift,
        seed: u64::from(seed),
    };
    Box::into_raw(Box::new(WowHandle {
        wow: WowFlutter::new(sr, params),
        planes: Planes::new(2, max_frames),
    }))
}

/// How late the output is, in frames.
///
/// # Safety
/// `h` comes from `wow_new` and is not freed.
#[no_mangle]
pub unsafe extern "C" fn wow_latency(h: *mut WowHandle) -> u32 {
    (*h).wow.latency() as u32
}

/// The left plane; the right plane follows it, `max_frames` further.
///
/// # Safety
/// `h` comes from `wow_new` and is not freed.
#[no_mangle]
pub unsafe extern "C" fn wow_planes(h: *mut WowHandle) -> *mut f32 {
    (*h).planes.data.as_mut_ptr()
}

/// Wobbles the first `n` frames of both planes in place.
///
/// # Safety
/// `h` comes from `wow_new` and is not freed.
#[no_mangle]
pub unsafe extern "C" fn wow_process(h: *mut WowHandle, n: u32) {
    let h = &mut *h;
    let n = (n as usize).min(h.planes.max_frames);
    let (l, r) = h.planes.data.split_at_mut(h.planes.max_frames);
    h.wow.process_block(&mut l[..n], &mut r[..n]);
}

/// # Safety
/// `h` comes from `wow_new` and is not used again.
#[no_mangle]
pub unsafe extern "C" fn wow_free(h: *mut WowHandle) {
    drop(Box::from_raw(h));
}

/// As after `frames` frames (`WowFlutter::seek`).
///
/// # Safety
/// `h` comes from `wow_new` and is not freed.
#[no_mangle]
pub unsafe extern "C" fn wow_seek(h: *mut WowHandle, frames: f64) {
    (*h).wow.seek(frames.max(0.0) as u64);
}

#[no_mangle]
pub extern "C" fn drift_new(
    sr: f64,
    depth_db: f64,
    period_sec: f64,
    seed: u32,
    max_frames: u32,
) -> *mut DriftHandle {
    Box::into_raw(Box::new(DriftHandle {
        drift: GainDrift::new(sr, depth_db, period_sec, u64::from(seed)),
        planes: Planes::new(2, max_frames),
    }))
}

/// The left plane; the right plane follows it, `max_frames` further.
///
/// # Safety
/// `h` comes from `drift_new` and is not freed.
#[no_mangle]
pub unsafe extern "C" fn drift_planes(h: *mut DriftHandle) -> *mut f32 {
    (*h).planes.data.as_mut_ptr()
}

/// As after `frames` frames.
///
/// # Safety
/// `h` comes from `drift_new` and is not freed.
#[no_mangle]
pub unsafe extern "C" fn drift_seek(h: *mut DriftHandle, frames: f64) {
    (*h).drift.seek(frames.max(0.0) as u64);
}

/// Moves the level of the first `n` frames of both planes in place.
///
/// # Safety
/// `h` comes from `drift_new` and is not freed.
#[no_mangle]
pub unsafe extern "C" fn drift_process(h: *mut DriftHandle, n: u32) {
    let h = &mut *h;
    let n = (n as usize).min(h.planes.max_frames);
    let (l, r) = h.planes.data.split_at_mut(h.planes.max_frames);
    h.drift.process_block(&mut l[..n], &mut r[..n]);
}

/// # Safety
/// `h` comes from `drift_new` and is not used again.
#[no_mangle]
pub unsafe extern "C" fn drift_free(h: *mut DriftHandle) {
    drop(Box::from_raw(h));
}

#[no_mangle]
pub extern "C" fn follower_new(
    sr: f64,
    attack_ms: f64,
    release_ms: f64,
    max_frames: u32,
) -> *mut FollowerHandle {
    Box::into_raw(Box::new(FollowerHandle {
        follower: Follower::new(sr, attack_ms, release_ms),
        planes: Planes::new(2, max_frames),
    }))
}

/// The input plane; the envelope plane follows it, `max_frames` further.
///
/// # Safety
/// `h` comes from `follower_new` and is not freed.
#[no_mangle]
pub unsafe extern "C" fn follower_planes(h: *mut FollowerHandle) -> *mut f32 {
    (*h).planes.data.as_mut_ptr()
}

/// Writes the envelope of the first `n` input frames to the envelope plane.
///
/// # Safety
/// `h` comes from `follower_new` and is not freed.
#[no_mangle]
pub unsafe extern "C" fn follower_process(h: *mut FollowerHandle, n: u32) {
    let h = &mut *h;
    let n = (n as usize).min(h.planes.max_frames);
    let (input, out) = h.planes.data.split_at_mut(h.planes.max_frames);
    h.follower.process_block(&input[..n], &mut out[..n]);
}

/// # Safety
/// `h` comes from `follower_new` and is not used again.
#[no_mangle]
pub unsafe extern "C" fn follower_free(h: *mut FollowerHandle) {
    drop(Box::from_raw(h));
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn glue_new(
    sr: f64,
    threshold_db: f64,
    ratio: f64,
    knee_db: f64,
    attack_ms: f64,
    release_ms: f64,
    makeup_db: f64,
    max_frames: u32,
) -> *mut GlueHandle {
    let params = GlueParams {
        threshold_db,
        ratio,
        knee_db,
        attack_ms,
        release_ms,
        makeup_db,
    };
    Box::into_raw(Box::new(GlueHandle {
        glue: Glue::new(sr, params),
        planes: Planes::new(2, max_frames),
    }))
}

/// New parameters for a running compressor; its reduction carries on from where it was.
///
/// # Safety
/// `h` comes from `glue_new` and is not freed.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub unsafe extern "C" fn glue_set(
    h: *mut GlueHandle,
    sr: f64,
    threshold_db: f64,
    ratio: f64,
    knee_db: f64,
    attack_ms: f64,
    release_ms: f64,
    makeup_db: f64,
) {
    (*h).glue.set_params(
        sr,
        GlueParams {
            threshold_db,
            ratio,
            knee_db,
            attack_ms,
            release_ms,
            makeup_db,
        },
    );
}

/// The left plane; the right plane follows it, `max_frames` further.
///
/// # Safety
/// `h` comes from `glue_new` and is not freed.
#[no_mangle]
pub unsafe extern "C" fn glue_planes(h: *mut GlueHandle) -> *mut f32 {
    (*h).planes.data.as_mut_ptr()
}

/// Compresses the first `n` frames of both planes in place.
///
/// # Safety
/// `h` comes from `glue_new` and is not freed.
#[no_mangle]
pub unsafe extern "C" fn glue_process(h: *mut GlueHandle, n: u32) {
    let h = &mut *h;
    let n = (n as usize).min(h.planes.max_frames);
    let (l, r) = h.planes.data.split_at_mut(h.planes.max_frames);
    h.glue.process_block(&mut l[..n], &mut r[..n]);
}

/// # Safety
/// `h` comes from `glue_new` and is not used again.
#[no_mangle]
pub unsafe extern "C" fn glue_free(h: *mut GlueHandle) {
    drop(Box::from_raw(h));
}
