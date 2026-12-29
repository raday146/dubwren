# Spike S5: does the bundled ffmpeg support every prep op?

Throwaway. Answers SPEC.md §4.8.6 (op table + ⚠ items), §6 Spike S5, §4.8.4 I1/I3. Nothing here ships. Feeds the op compiler.

Tested with the **bundled** sidecar from `just fetch-sidecars` (`src-tauri/binaries/ffmpeg-aarch64-apple-darwin`): **ffmpeg 9.0.2, LGPL build** (libavfilter 12.1.102; configure has no `--enable-gpl`; no libsoxr, no libsamplerate), macOS arm64 (Apple M2, 8 cores). Not Homebrew's ffmpeg.

The spike's scripts are not in this repository.

Metric: `residual = 20*log10(rms(ffmpeg_out - ref) / rms(ref))` over the whole stereo file; reference computed in float64 (scipy `lfilter`, FFT resampling, time-varying delay line). Length is compared with `==` on the sample count read back from the float32 WAV. Test signal: 8 s decorrelated stereo, coloured noise + tones (45 Hz...9 kHz) + a 55 Hz kick-like thump, peak 0.5; a copy brickwalled at 20 kHz (`band_limit_hz`) is used wherever resampling is involved (real music has no energy at Nyquist; a full-band noise floor costs any finite-transition resampler -40 dB by itself).

## Verdict

**Every op compiles, preserves length exactly, and matches its numpy reference (-60 dB limit)**, but three entries of the §4.8.6 table need to change before the op compiler builds on them:

1. `asoftclip=...:oversample=4` is **broken in this build**; use an explicit `aresample` sandwich (or drop oversampling).
2. ffmpeg biquads must run in **double** (`aformat=sample_fmts=dblp` first), or low-frequency filters fail the -60 dB criterion.
3. `vibrato` **delays the audio by 2.5-5 ms** (not length-preserving in the timing sense, breaks I1) and must be compensated (`apad` + `atrim`).

**Speed:** the two default built-in Prep Presets prep 4 x 4 min in 3.4-4.2 s wall on this M2 (load 11-20), but three or four saturating stems take 6.7-8.2 s; the 4x oversampling sandwich is 85-90 % of the cost (see Performance; the load was never <= 3, so a quiet repeat is still owed).

Plus two simplifications: per-channel `peq` and `monoBass` do not need `channelsplit`/`join` or `-filter_complex` at all.

## Per-op results (residual vs numpy reference, length exact in every case)

| Op | Parameter points tested | Residual | Compiles to (exact strings that worked) |
|---|---|---|---|
| `highpass` 12 / 24 | 20, 30, 120, 1000 Hz | **-152 dB** | `aformat=sample_fmts=dblp,highpass=f=30:p=2` ; 24 dB: `...,highpass=f=30:p=2,highpass=f=30:p=2` |
| `lowpass` 12 / 24 | 1000, 9000, 12000, 20000 Hz | **-152 dB** | `aformat=sample_fmts=dblp,lowpass=f=9000:p=2` (x2 for 24) |
| `shelf` low/high | 20..16000 Hz, -6/-1.5/+6 dB | **-152 dB** | `aformat=sample_fmts=dblp,lowshelf=f=100:g=-6` / `highshelf=f=6000:g=-1.5` |
| `peq` both | 20..16000 Hz, Q 0.3-4, +-6 dB | **-152 dB** | `aformat=sample_fmts=dblp,equalizer=f=70:t=q:w=1:g=-2` |
| `peq` left / right | 80 Hz Q1 +6 dB | **-153.5 dB**, untouched channel bit-identical | `...equalizer=f=80:t=q:w=1:g=6:c=FL` / `:c=FR` |
| `gain` | -24, -2.5, +6 dB | -150 dB | `volume=-2.5dB` |
| `width` | 0, 50, 100, 150 % | -149 dB (100 % = -156 dB, identity to float rounding) | `extrastereo=m=1.2:c=false` |
| `monoBass` | 60, 120, 200 Hz | **-152 dB** | `aformat=sample_fmts=dblp,pan=stereo\|c0=0.5*c0+0.5*c1\|c1=0.5*c0-0.5*c1,highpass=f=120:p=2:c=FR,pan=stereo\|c0=c0+c1\|c1=c0-c1` |
| `saturate` | drive 0-9 dB, mix 0-100 % (band-limited signal) | **-78 ... -100 dB** vs 4x-oversampled reference | graph below |
| `tapeWobble` | 0.5-6 cents @ 0.3-1.0 Hz | **-152 dB** (-63.8 dB at 0.7 and 0.35 Hz, see caveat) | `apad=pad_len=197,vibrato=f=1:d=0.221521,atrim=start_sample=197,asetpts=PTS-STARTPTS` |

Chains: the §4.8.10 Drum Replacement chain (hp24 + peq + monoBass + saturate) -98.8 dB; Lo-Fi chains -99 ... -152 dB; a six-op chain with graph in the middle plus wobble -94 dB. Lengths held exactly for inputs of 1, 100, 221, 1000, 44117 and 133321 samples through saturate + tapeWobble + monoBass + per-channel peq.

Notes on definitions the table leaves open (the references pin these; the op compiler should too):

- `highpass`/`lowpass` slope 24 = **two identical Q 0.707 biquads in series** (what the spec table says). That is a Linkwitz-Riley 4th order (-6 dB at the corner), not a Butterworth 4th order (-3 dB). A true Butterworth 24 dB would use `w=0.541196` then `w=1.30656` with `t=q`. Decision for the spec owner; both compile.
- `shelf` has no width in the table: ffmpeg's default is `t=q:w=0.5` (gentle, Q 0.5). The reference uses RBJ shelves with Q 0.5. If a different slope is ever wanted, add `:t=q:w=...`.
- `peq` uses `t=q`; ffmpeg's default `width_type` is also `q`, but keep it explicit.

## The four ⚠ items

### ⚠ 1. Per-channel `peq` selection: resolved, no subgraph needed

The biquad family (`equalizer`, `highpass`, `lowpass`, `lowshelf`, `highshelf`) has a `channels` option (`c`). `equalizer=f=80:t=q:w=1:g=6:c=FL` filters only the left channel and leaves the right bit-identical (verified `np.array_equal`), and likewise `c=FR`. This was verified on stereo inputs only. `channelsplit` -> filter -> `join` is not needed, so `peq` stays a 1-in/1-out op and chains containing it still compile to a plain `-af`. Residual -153.5 dB vs the numpy reference (filter on one column only).

`monoBass` uses the same option: mid/side with `pan`, then `highpass=...:c=FR` on the side channel only, then rebuild with `pan`. This is one `-af` chain, no `-filter_complex`:

```
aformat=sample_fmts=dblp,pan=stereo|c0=0.5*c0+0.5*c1|c1=0.5*c0-0.5*c1,highpass=f=120:p=2:c=FR,pan=stereo|c0=c0+c1|c1=c0-c1
```

(`pan` with `=` coefficients does not normalize; M=(L+R)/2, S=(L-R)/2, L=M+S, R=M-S exactly. A 30 Hz pure side signal is removed by `belowHz=200`.)

### ⚠ 2. `asoftclip` oversampling: the option is broken; use an `aresample` sandwich

`asoftclip=type=tanh:oversample=4` exists in the bundled build (options: `type`, `threshold`, `output`, `param`, `oversample` 1..64) but is **unusable**: for any `oversample > 1` the filter has about **-6 dB gain** (-5.7 dB at 100 Hz up to -3.9 dB at 20 kHz, i.e. frequency dependent) and a **frequency-dependent delay of about 1 sample** (0.8-1.3 samples). An impulse of 0.1 comes back as 0.0021, 0.058, -0.0088, ... (peak one sample late and about 40 % down). Residual against both the plain and the oversampled reference is only -6 dB. `test_asoftclip_oversample_option_is_unusable_in_bundled_build` pins this. `oversample=1` (default) is exact: -145 dB vs `tanh(k*x)/k`.

What works, with sample rates filled in by the compiler (`4*sr`, `sr`; 176400 / 44100 for conformed sources, §4.3):

```
[w0]volume=1.5dB,aresample=176400:filter_size=64:cutoff=0.99,asoftclip=type=tanh,aresample=44100:filter_size=64:cutoff=0.99,volume=-1.5dB[s0]
```

- Up/down with swr, length-preserving, group delay 0.03 samples (measured), passband flat to 20 kHz (+0.014 dB). swr's **default** filter (`filter_size=32`, `cutoff=0.97`) rolls off already at 20 kHz (-1.7 dB) and only reaches -53 dB on the band-limited signal, so the explicit `filter_size=64:cutoff=0.99` matters.
- Result vs the ideal (FFT) 4x-oversampled reference: -85 / -79 / -74 dB at drive 1.5 / 6 / 9 dB (band-limited music-like signal). Whole saturate op incl. dry/wet mix: -78 ... -100 dB.
- Is it worth it? On the broadband test signal oversampling changes the output only by -61.5 dB at +9 dB drive (plain `asoftclip` vs 4x reference). On a bright signal it is audible: a 10 kHz sine at +9 dB drive aliases to **-19 dB** without oversampling vs **-70 dB** with the sandwich (`test_swr_sandwich_beats_plain_on_aliasing`).
- Cost: see Performance. The sandwich is the dominant cost of the whole prep chain. Option for the spec owner: 2x instead of 4x, or no oversampling at drive <= ~3 dB.

### ⚠ 3. `amix` normalization: resolved

`amix` has `normalize` (boolean) in this build and **it defaults to true**: output = sum(w_i * in_i) / sum(w_i). Verified with weights `0.5 0.25`: `normalize=0` -> `0.5*dry + 0.25*wet` (-148 dB), `normalize=1` -> divided by 0.75 (-150 dB). The compiler must write `normalize=0` explicitly. Weights are space-separated, quoted, ordered as the inputs (`[dry][wet]`), and `%.6g` numbers incl. `1e-05` parse. `weights='1 0'` gives an exact copy (-582 dB), `'0 1'` the wet signal. `duration=longest` keeps the exact input length and the first/last 100 samples match to 3e-8.

```
[a0]asplit=2[d1][w1];[w1]volume=...;[d1][s1]amix=inputs=2:weights='0.8 0.2':normalize=0:duration=longest[a1]
```

with weights `(1 - mix, mix)`. `normalize` is part of ffmpeg >= 4.4, so the pinned 9.0.2 is fine; golden tests catch a bump.

### ⚠ 4. `vibrato` depth mapping from cents, and a latency the table does not mention

`vibrato=f=<hz>:d=<depth>` (`f` 0.1-20000 Hz, `d` 0-1). Measured with a 1 kHz tone (instantaneous phase delay via Hilbert, sinusoid least-squares fit, residual 0.0004 samples), 44.1 kHz:

```
delay(n) = 221 - 110*d*(1 - cos(2*pi*(n mod T)/T))   samples,   T = lrint-ish(sr/f)
```

i.e. the output is `x(n - delay(n))` with **linear interpolation** (an impulse becomes two taps whose weights match this formula). Delay swings between 221 and 221-220d samples: a **peak modulation of 110*d samples (2.494 ms * d)** around a **mean delay of 221-110d samples (5.0 ms at d=0, 2.5 ms at d=1)**. So:

- peak pitch deviation in cents: `cents = 1200*log2(1 + 2*pi*f*A)` with `A = 110*d/sr` seconds, hence
  **`d = (2^(cents/1200) - 1) / (2*pi*f * 110/sr)`**. Verified by measurement: 6 cents @ 1 Hz -> d=0.221521 -> measured 6.0000 cents; 6 @ 0.3 Hz -> d=0.738402 -> 6.0000; 3 @ 0.7 -> d=0.158092 -> 3.0000 (tests assert within 1 %). Over the spec's whole range (0-6 cents at 0.3-1.0 Hz) d stays <= 0.74, inside the filter's 0-1; the maximum representable is 8.1 cents at 0.3 Hz.
- "cents" is interpreted as **peak** deviation (+-). If the spec means peak-to-peak, halve the input.
- **The filter delays everything by 110-221 samples (2.5-5 ms) and the output length stays the same, so the last 2.5-5 ms of the audio is cut off.** That violates I1 ("timing sample-exact"). Compensation that works inside ffmpeg:

```
apad=pad_len=N,vibrato=f=1:d=0.221521,atrim=start_sample=N,asetpts=PTS-STARTPTS      N = round(221 - 110*d)
```

  Pad N zeros at the end, run vibrato, drop the first N samples. Length is exactly preserved (24 tests, odd lengths down to 1 sample), the static offset is < 1 sample (Gaussian-pulse centroid test), and the numpy delay-line reference matches at -152 dB. `221 = round(0.005*sr + 0.5)` is the filter's 5 ms buffer; it is sample-rate dependent, so the op compiler should compile `N`/the `110*d` slope from `sr` (only 44.1 kHz was measured; the 48 kHz constants must be re-derived if sources are not conformed).
- Caveat: the LFO table length is a rounded `sr/f`; for 0.7 Hz and 0.35 Hz (44100/f = 63000.00000000001) my reference's table is off by one sample and the residual is -63.8 dB instead of -152 dB. Still passes; not a defect.
- `vibrato` is off in all built-ins, so none of this affects shipped presets; it is a vocabulary-completeness item.

## Other findings the op compiler needs

- **Biquads must run in double precision.** ffmpeg's biquad filters work in the negotiated sample format; with float32 input they use float32 direct-form-I state, and a 20 Hz highpass (the range minimum) leaves a **-58.6 dB** residual (30 Hz: -64.8, 1 kHz: -112.7). Prefixing `aformat=sample_fmts=dblp` makes every biquad -152 dB, which is just the float32 output rounding. The compiler emits it before every group of biquads (it is a no-op when the stream is already double). Alternative `a=zdf`/`a=tdii` transforms did not fix the 20 Hz case (zdf -110 dB, tdii -58.6 dB). `volume`, `extrastereo`, `asoftclip`, `amix`, `vibrato` and `pan` negotiate their own formats; no extra `aformat` needed. Final output: `-c:a pcm_f32le` (converts back automatically).
- **Graph assembly**: with the findings above only `saturate` needs `-filter_complex`. `peq` per-channel and `monoBass` stay in `-af`. `compile_chain()` shows the generated labelling (`[0:a]...[a0];[a0]asplit=2[d1][w1];...[a1]`), a trailing run of linear filters closes with the last label and `-map [aN]`. A chain with only a saturate step and nothing else: `[0:a]asplit=2[d0][w0];...[a0]`.
- `extrastereo=m=<pct/100>:c=false`: matches `avg + m*(x-avg)`; `c=false` (no clipping) is needed so the float stream is never clipped.
- `volume=<db>dB` is exact (-150 dB) and handles `%.6g` negatives such as `-2.5dB`; a `saturate` with `driveDb=0` compiles to `volume=0dB` and works.
- Disabled ops are omitted; an empty chain is a plain `-c:a pcm_f32le` copy (0.09 s per 4-min stem).
- The bundled ffmpeg contains every filter used: `highpass lowpass lowshelf highshelf equalizer volume asoftclip amix extrastereo vibrato pan asplit aformat aresample apad atrim asetpts`. `channelsplit`/`join` also exist but are unnecessary.

## Performance: 4 stems x 4 min

Setup: 4 stereo 44.1 kHz float32 WAVs of 240 s (84.7 MB each) on the local SSD, one ffmpeg process per stem (arguments exactly as §4.8.6: `-nostdin -hide_banner -v error -i ... -c:a pcm_f32le -map_metadata -1 -fflags +bitexact -flags:a +bitexact -y .tmp-<stem>.wav`), `jobs` = how many run at once. Machine: **Apple M2, 8 cores (4P+4E), not an M1 Pro** (no M1 Pro available; the M1 Pro has 8P+2E, the M2's 4P+4E is the weaker for this load). Wall time is the whole set; CPU is ffmpeg user+sys, which is the number that stays meaningful under load.

**Load caveat (honest).** Other agents were building and running tests on this Mac the whole time. `uptime` load average at the start of each run is; the load was **never below ~11** during the benchmark (it ranged 11-120; 20-60 typical), so no run satisfies the "load avg <= 3" condition and a quiet repeat was not possible. Below, runs started at load 11-20 are the "least loaded" figures and runs at load 40-100 are the loaded ones; CPU seconds agree across both. All figures are best/typical of 3 runs.

Per-op CPU on a single 4-minute stem (load ~50-100, best of 3; cpu s / wall s):

| Op (as compiled) | CPU s | wall s |
|---|---|---|
| pass-through copy | 0.17 | 0.09 |
| highpass 24 dB (`aformat` dbl + 2 biquads) | 0.41 | 0.33 |
| same, float32 (no `aformat`) | 0.35 | 0.28 |
| peq / monoBass / width / gain | 0.40 / 0.31 / 0.18 / 0.18 | 0.27 / 0.27 / 0.13 / 0.11 |
| tapeWobble (apad + vibrato + atrim) | 0.35 | 0.30 |
| saturate, plain `asoftclip` (no oversampling) | 0.46 | 0.45 |
| **saturate, swr sandwich 4x `filter_size=64:cutoff=0.99` (spike choice)** | **4.69** | **4.44** |
| saturate, sandwich 4x swr default filter | 2.78 | 2.42 |
| saturate, sandwich 2x `filter_size=64:cutoff=0.99` | 2.79 | 2.57 |
| saturate, sandwich 2x `filter_size=32:cutoff=0.97` | 1.62 | 1.29 |

Everything except the oversampled saturate costs 0.2-0.4 CPU s per 4-minute stem; **the oversampling sandwich is 85-90 % of the whole prep cost**.

Whole-set results (jobs = parallel ffmpeg processes; the three numbers are the three runs, wall s):

| Scenario | jobs | wall s (runs, load at start 11-20) | wall s (runs at load 40-100) | CPU s total |
|---|---|---|---|---|
| **Lo-Fi Tape built-in** (bass hp24+sat, other lp+shelf+sat, drums/vocals pass-through) | 2 | 3.72, 3.49, 3.42 | 4.09, 6.97, 6.23 | 7.6-8.6 (12.4 loaded) |
| Lo-Fi Tape built-in | 4 | 3.48, 4.73, 5.58 | 5.26, 4.79, 4.85 | 7.9-11.2 |
| **Drum Replacement built-in** (no_drums hp24+peq+monoBass+sat; drums guide copy) | 2 / 4 | 3.54, 3.49, 4.15 / 3.66, 3.44, 3.45 | not run | 3.9-4.3 |
| Lo-Fi with drum tape character + vocals roll-off on (3 sat stems) | 2 | 6.78, 6.73 | 23.9 (load spike) | 11.4-15.7 |
| Worst case: Drum Replacement chain on all 4 stems (4 sat) | 4 | 8.20 (load 35-60) | 8.2-10.7 | 23.2-24.1 |
| Worst case + width + tapeWobble | 4 | 9.0-11.3 | 6.2-8.1 | 24.2-25.0 |
| Same 4 chains **without** the saturate step | 4 | 0.9-1.6 | 0.9-1.0 | 2.7-3.4 |
| Pass-through copy x 4 (I/O floor) | 4 | 0.27-0.47 | 0.21-0.22 | 0.7-0.9 |

Verdict on "<= 5 s":

- The **two shipped default workloads meet it on this M2**: Lo-Fi Tape 3.4-3.7 s (jobs=2, load 11-20) and Drum Replacement 3.4-4.2 s. Each is bounded by its single heaviest chain (about 3.5-4.3 s CPU, one saturate sandwich), so more cores do not help below that; they need `jobs` >= number of saturating stems.
- It is **not met** if three or four stems each carry a saturate step (Lo-Fi with drum tape character on: 6.7 s; all-four-sat worst case: 8.2 s at load 35-60, CPU 23.7 s i.e. about 6 s per stem with 4 free cores).
- An M1 Pro has similar single-core speed to this M2 (and 8 performance cores instead of 4), so expect similar figures per chain; the target should be restated as below, or the sandwich made cheaper.

Cost/quality of the sandwich variants (residuals vs the ideal 4x reference, +9 dB drive; "10 kHz alias" is the residual on a bright 10 kHz sine, the audible benefit; CPU s per 64 s stereo, load 40-50):

| Variant | wet path vs ref4 | 10 kHz alias vs ref4 | CPU |
|---|---|---|---|
| no oversampling | -61.4 dB | -19.0 dB | 0.10 |
| **4x, fs64 / cutoff 0.99 (compiled above)** | **-73.8 dB** | -70.1 dB | 0.95 |
| 4x, fs32 / 0.99 | -57.3 dB | -69.2 dB | 0.51 |
| 4x, up fs32 / down fs64, 0.99 | -64.3 dB | -69.6 dB | 1.28 |
| 4x, swr defaults (fs32, 0.97) | -53.4 dB | -68.4 dB | 0.75 |
| 2x, fs64 / 0.99 | -73.8 dB | -52.5 dB | 0.70 |
| 2x, swr defaults | -53.4 dB | -52.5 dB | 0.45 |

Anti-aliasing is about the same (-68 ... -70 dB) for every 4x variant; the filter length only changes how close the passband edge (> 19 kHz) is to the ideal reference, which is what the -60 dB criterion measures. Recommendation for the spec owner (decision, not mine): keep **4x fs64** (meets the -60 dB criterion with margin) and restate the target as "<= 5 s for the built-in Prep Presets with default knobs, per-stem CPU about 4.5 s for a saturating stem", **or** take **4x fs32/0.99** (0.5 CPU/64 s, about 2 s per 4-minute stem, -57 dB passband-edge deviation, same alias suppression) and amend the criterion to the audible metric. The per-op timing above is by far the dominant knob; nothing else in the table is worth tuning.

Not measured here: the linked-gain peak scan and `prep.derive` (numpy, §4.8.7), WAV length verification and atomic rename; all are linear passes over 4 x 85 MB and are expected to cost well under a second.

## Caveats

- Benchmarks ran on an **M2** (4P+4E) under load >= 11; wall figures are upper bounds on a quiet machine, CPU seconds are the stable numbers. Repeat on an M1 Pro on a quiet machine before relying on the 5 s figure.
- Only 44.1 kHz stereo was measured; the vibrato constants (221, 110) and swr sample rates are rate dependent. The compiler must receive `sr` and `channels` and refuse non-stereo input for `peq` `c=FL/FR`, `monoBass`, `width`.
- The references are float64 numpy/scipy implementations written for this spike (RBJ biquads, FFT resampling, delay line). They pin what ffmpeg 9.0.2 does; they are not the engine's reference code.
- A -60 dB criterion is easy for the linear ops (they land at -152 dB, the float32 output rounding); it only constrains saturate (-78 ... -100 dB) and wobble.
- The golden tests run the exact §4.8.6 output arguments (`-c:a pcm_f32le -map_metadata -1 -fflags +bitexact -flags:a +bitexact`) and read the result back with scipy.
- Nothing here ships; `spikes/` is never bundled.
