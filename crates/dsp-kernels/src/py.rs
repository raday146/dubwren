//! The Python extension (`dsp_kernels`) for the engine. Audio crosses as little-endian float32
//! `bytes` (`numpy.ndarray.tobytes()` / `numpy.frombuffer(..., "<f4")`). The kernels keep their
//! state between calls, so a track can be fed in chunks.

use pyo3::{exceptions::PyValueError, prelude::*, types::PyBytes};

use crate::limiter;
use crate::master::{self, WowFlutterParams};
use crate::GlueParams;

fn samples(bytes: &[u8]) -> PyResult<Vec<f32>> {
    let (words, rest) = bytes.as_chunks::<4>();
    if !rest.is_empty() {
        return Err(PyValueError::new_err(
            "audio is float32: the byte length must be a multiple of 4",
        ));
    }
    Ok(words.iter().map(|w| f32::from_le_bytes(*w)).collect())
}

/// Both channels, which must be equally long.
fn planes(left: &[u8], right: &[u8]) -> PyResult<(Vec<f32>, Vec<f32>)> {
    let (l, r) = (samples(left)?, samples(right)?);
    if l.len() != r.len() {
        return Err(PyValueError::new_err("left and right differ in length"));
    }
    Ok((l, r))
}

/// The samples as little-endian bytes, written straight into the new `bytes` object.
fn bytes<'py>(py: Python<'py>, samples: &[f32]) -> PyResult<Bound<'py, PyBytes>> {
    PyBytes::new_with(py, samples.len() * 4, |out| {
        for (dst, v) in out.as_chunks_mut::<4>().0.iter_mut().zip(samples) {
            *dst = v.to_le_bytes();
        }
        Ok(())
    })
}

/// `process` over float32 `left` and `right` (equal length), in place and without the GIL; both
/// come back as float32 bytes.
fn stereo<'py>(
    py: Python<'py>,
    left: &[u8],
    right: &[u8],
    process: impl FnOnce(&mut [f32], &mut [f32]) + Send,
) -> PyResult<(Bound<'py, PyBytes>, Bound<'py, PyBytes>)> {
    let (mut l, mut r) = planes(left, right)?;
    py.detach(|| process(&mut l, &mut r));
    Ok((bytes(py, &l)?, bytes(py, &r)?))
}

/// Peak envelope follower with separate attack and release (milliseconds).
#[pyclass]
struct Follower(crate::Follower);

#[pymethods]
impl Follower {
    #[new]
    fn new(sample_rate: f64, attack_ms: f64, release_ms: f64) -> Self {
        Self(crate::Follower::new(sample_rate, attack_ms, release_ms))
    }

    /// The envelope of float32 `audio`, as float32 bytes of the same length.
    fn process<'py>(&mut self, py: Python<'py>, audio: &[u8]) -> PyResult<Bound<'py, PyBytes>> {
        let input = samples(audio)?;
        let mut out = vec![0.0f32; input.len()];
        py.detach(|| self.0.process_block(&input, &mut out)); // the loop runs without the GIL
        bytes(py, &out)
    }
}

/// Glue compressor: feed-forward, stereo-linked, soft knee, no look-ahead.
#[pyclass]
struct Glue(crate::Glue);

#[pymethods]
impl Glue {
    #[new]
    #[pyo3(signature = (sample_rate, threshold_db=-20.0, ratio=2.0, knee_db=6.0, attack_ms=20.0, release_ms=200.0, makeup_db=0.0))]
    fn new(
        sample_rate: f64,
        threshold_db: f64,
        ratio: f64,
        knee_db: f64,
        attack_ms: f64,
        release_ms: f64,
        makeup_db: f64,
    ) -> Self {
        let params = GlueParams {
            threshold_db,
            ratio,
            knee_db,
            attack_ms,
            release_ms,
            makeup_db,
        };
        Self(crate::Glue::new(sample_rate, params))
    }

    /// Compresses float32 `left` and `right` (equal length); returns both as float32 bytes.
    fn process<'py>(
        &mut self,
        py: Python<'py>,
        left: &[u8],
        right: &[u8],
    ) -> PyResult<(Bound<'py, PyBytes>, Bound<'py, PyBytes>)> {
        stereo(py, left, right, |l, r| self.0.process_block(l, r))
    }
}

/// Wow and flutter: a modulated delay, `latency` samples late (SPEC §4.7.2).
#[pyclass]
struct WowFlutter(master::WowFlutter);

#[pymethods]
impl WowFlutter {
    #[new]
    fn new(
        sample_rate: f64,
        wow_cents: f64,
        wow_hz: f64,
        flutter_cents: f64,
        flutter_hz: f64,
        drift: f64,
        seed: u64,
    ) -> Self {
        let params = WowFlutterParams {
            wow_cents,
            wow_hz,
            flutter_cents,
            flutter_hz,
            drift,
            seed,
        };
        Self(master::WowFlutter::new(sample_rate, params))
    }

    #[getter]
    fn latency(&self) -> usize {
        self.0.latency()
    }

    fn process<'py>(
        &mut self,
        py: Python<'py>,
        left: &[u8],
        right: &[u8],
    ) -> PyResult<(Bound<'py, PyBytes>, Bound<'py, PyBytes>)> {
        stereo(py, left, right, |l, r| self.0.process_block(l, r))
    }
}

/// Slow random gain within ±`depth_db` (SPEC §4.7.2).
#[pyclass]
struct GainDrift(master::GainDrift);

#[pymethods]
impl GainDrift {
    #[new]
    fn new(sample_rate: f64, depth_db: f64, period_sec: f64, seed: u64) -> Self {
        Self(master::GainDrift::new(
            sample_rate,
            depth_db,
            period_sec,
            seed,
        ))
    }

    fn process<'py>(
        &mut self,
        py: Python<'py>,
        left: &[u8],
        right: &[u8],
    ) -> PyResult<(Bound<'py, PyBytes>, Bound<'py, PyBytes>)> {
        stereo(py, left, right, |l, r| self.0.process_block(l, r))
    }
}

/// True-peak limiter, stereo-linked, `latency` samples late (SPEC §4.7.2).
#[pyclass]
struct Limiter(limiter::Limiter);

#[pymethods]
impl Limiter {
    #[new]
    fn new(sample_rate: f64, ceiling_db: f64, release_ms: f64) -> Self {
        Self(limiter::Limiter::new(sample_rate, ceiling_db, release_ms))
    }

    #[getter]
    fn latency(&self) -> usize {
        self.0.latency()
    }

    /// The most it has turned the signal down so far, in dB.
    #[getter]
    fn reduction_db(&self) -> f64 {
        self.0.reduction_db()
    }

    fn process<'py>(
        &mut self,
        py: Python<'py>,
        left: &[u8],
        right: &[u8],
    ) -> PyResult<(Bound<'py, PyBytes>, Bound<'py, PyBytes>)> {
        stereo(py, left, right, |l, r| self.0.process_block(l, r))
    }
}

/// The true peak of a stereo signal fed in blocks (SPEC §4.7.2). Its last `latency` frames only count once
/// as many more have followed.
#[pyclass]
#[derive(Default)]
struct TruePeak {
    meter: limiter::TruePeak,
    peak: f64,
}

#[pymethods]
impl TruePeak {
    #[new]
    fn new() -> Self {
        Self::default()
    }

    #[getter]
    fn latency(&self) -> usize {
        limiter::TruePeak::LATENCY
    }

    /// Begins as if this frame had been there all along, not silence.
    fn hold(&mut self, left: f64, right: f64) {
        self.meter.hold([crate::finite(left), crate::finite(right)]);
    }

    /// The highest level so far, linear.
    fn process(&mut self, py: Python<'_>, left: &[u8], right: &[u8]) -> PyResult<f64> {
        let (l, r) = planes(left, right)?;
        py.detach(|| {
            for (l, r) in l.iter().zip(&r) {
                let frame = [crate::finite(f64::from(*l)), crate::finite(f64::from(*r))];
                self.peak = self.meter.push(frame, self.peak).1.max(self.peak);
            }
        });
        Ok(self.peak)
    }

    /// The frames whose level, up to the frame after them, reaches `limit` (linear), counted from
    /// the start of this block. The level comes `latency` frames late, so the first may be negative.
    fn reaching(
        &mut self,
        py: Python<'_>,
        left: &[u8],
        right: &[u8],
        limit: f64,
    ) -> PyResult<Vec<i64>> {
        let (l, r) = planes(left, right)?;
        Ok(py.detach(|| {
            let mut frames = Vec::new();
            for (at, (l, r)) in (-(limiter::TruePeak::LATENCY as i64)..).zip(l.iter().zip(&r)) {
                let frame = [crate::finite(f64::from(*l)), crate::finite(f64::from(*r))];
                if self.meter.push(frame, limit).1 >= limit {
                    frames.push(at);
                }
            }
            frames
        }))
    }
}

#[pymodule]
fn dsp_kernels(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_class::<Follower>()?;
    m.add_class::<Glue>()?;
    m.add_class::<WowFlutter>()?;
    m.add_class::<GainDrift>()?;
    m.add_class::<Limiter>()?;
    m.add_class::<TruePeak>()?;
    Ok(())
}
