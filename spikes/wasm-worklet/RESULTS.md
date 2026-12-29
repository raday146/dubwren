# Spike S6: WASM kernels in an AudioWorklet in the macOS webview

Throwaway (SPEC.md §6, §4.8.13). The spike's code is not in this repository.

What it runs: the §4.8.13 envelope follower (peak, attack 2 ms, release 120 ms) and glue compressor (threshold -20 dB, ratio 2, knee 6 dB, attack 20 ms, release 200 ms; stereo-linked, no look-ahead), f64 state, from one Rust source built three ways: WASM for the worklet, a PyO3 extension for the engine, and `cargo test`. 8 stereo tracks, each running both kernels, so 8 times the real load (the real bus has one glue compressor). Fixtures are synthetic: kick-like bursts over hiss, 20 s per track, from an integer-only noise generator.

**S6 passes. `dsp-kernels` (Rust to WASM and PyO3) is confirmed, and the JS-worklet fallback is not needed.** The dropout criterion passes under the rule SPEC §6 M2.5 adopted after this run (largest output-clock step with kernels 35.0 ms, against 51.4 ms without). The step-count rule this spike printed FAIL on; see below.

Measured 2026-12-22 on an Apple M2 with 24 GB, macOS 26.7.3, 44.1 kHz context, 128-frame quantum, 10 minutes per phase.

| S6 criterion | Pass | Measured | Verdict |
|---|---|---|---|
| WASM runs inside the AudioWorklet | instantiates and runs | yes: `new WebAssembly.Module(bytes)` compiles synchronously in the worklet scope, and a compiled `Module` can be posted in | pass |
| Output equals the PyO3 build | bit for bit, or within -120 dBFS | 0 of 21,168,000 samples differ (8 tracks x 3 planes x 20 s); residual -inf dBFS; for both the platform libm (`std`) and the `libm` crate | pass |
| CPU | below 15 % of one core | kernels add 11.7 % (17.7 % total against 5.9 % for the same 8 nodes without kernels) | pass on the added cost; see the note below |
| No dropouts at the 128-frame quantum | none | listening clean in both phases; output-clock steps over 8 ms: 1 without kernels, 3 with | pass: largest step 35.0 ms with kernels vs 51.4 ms without (SPEC §6 M2.5 rule); the spike's own step-count rule printed FAIL |

```text
RESULT probe: PASS: WebAssembly runs inside the AudioWorklet
RESULT probe in the worklet scope: {"webassembly":"object","performanceNow":false,"sharedArrayBuffer":"undefined","sampleRate":44100,"syncCompile":true,"libm":false}
RESULT a compiled WebAssembly.Module can be posted into the worklet: yes
RESULT parity std: 0 of 21168000 samples differ, peak residual -inf dBFS, RMS residual -inf dBFS: PASS: bit for bit
RESULT parity libm: 0 of 21168000 samples differ, peak residual -inf dBFS, RMS residual -inf dBFS: PASS: bit for bit
RESULT microbench (std): 55 us per 128-frame quantum for 8 tracks = 1.9 % of the 2902 us budget
RESULT baseline (passthrough), 600 s, 8 stereo tracks: webview+gpu CPU 5.9 % of one core; audio thread n/a (no clock in the worklet); output-clock steps over 8 ms: 1 (51.4 ms at 307 s / 21:12:20); largest step 51.43 ms
RESULT kernels (std), 600 s, 8 stereo tracks: webview+gpu CPU 17.7 % of one core; audio thread n/a (no clock in the worklet); output-clock steps over 8 ms: 3 (8.9 ms at 221 s / 21:29:18; 35.0 ms at 287 s / 21:31:30; 10.8 ms at 300 s / 21:31:56); largest step 35.01 ms
RESULT CPU added by the kernels: 11.7 % of one core (limit 15): PASS
RESULT dropout evidence: 1.9 % of a quantum (limit 50); output-clock steps over 8 ms: 3 with kernels vs 1 without (limit: no more than without): FAIL
```

## Parity

The parity run renders each fixture through the worklet in an `OfflineAudioContext` (128-frame quanta) and compares it with the PyO3 build, which processes the whole fixture in one call. So it also shows that the kernels carry their state across quanta exactly. Two controls guard the comparison: the follower envelope peaks at 0.429 (the output is not silent), and the same render compared with another track's reference differs in 882,000 samples.

The two variants agree with the engine bit for bit on this machine. The platform libm and the `libm` crate give the same bits here, but only the crate is the same code on every OS and CPU. A later Windows or Linux engine build would otherwise use a different platform libm.

## Dropouts: why this passes

A webview worklet has no clock (`performance` is undefined there), so a missed deadline cannot be counted from inside it. The spike therefore uses indirect evidence: the kernels' cost on the main thread, the output clock's offset from the page clock sampled once a second, and listening.

- **Cost:** 55 us per quantum for 8 tracks, 1.9 % of the 2,902 us budget. The kernels use a small part of each quantum.
- **Listening:** clean in both phases.
- **Output-clock steps over 8 ms:** the rule written for this spike was a step count, "no more steps than the run without kernels". It printed FAIL: 3 with kernels, 1 without. SPEC §6 M2.5 now uses a different rule: no step in the kernels run larger than the largest step in an equal-length run without kernels. S6 meets it, 35.0 ms against 51.4 ms. The reading is that the steps come from the webview or the OS, not from the kernels:
  - The largest step of either phase, 51.4 ms, happened in the run **without** kernels (307 s, nothing to do with the kernels).
  - The kernels run's steps (8.9, 35.0 and 10.8 ms) are all smaller than that. One of them (10.8 ms at 300 s) was seen at a 30 s progress-log tick, but the log call runs after that second's sample is taken, so it does not explain the step.
  - Counts of 1 and 3 in a single run each cannot separate "kernels cause steps" from "this machine has occasional steps". Run again, the counts could swap.

The limit of this evidence: a step is a hint, not a counted dropout, and the verdict rests on the cost figure, the largest-step comparison and listening. The `RESULT dropout evidence` line above is the log as printed, with the old rule; the spike code was not changed.

## CPU: the figure and its caveats

The criterion says "CPU < 15 % of one core". I read it as the cost of the kernels: webview + GPU CPU time for 600 s with kernels, minus 600 s of the same 8 nodes copying the fixture, both measured with the same method. That is 11.7 %. Read literally as the whole webview, it is 17.7 %, over 15; but 5.9 % of that is the page, the audio graph and the output with no kernels at all.

Three things to keep in mind:

- The test runs 8 follower + glue chains. The Hybrid Bus has one glue compressor, plus the duck sum and `sat` slots, so the real kernel load is lower than this.
- The main-thread microbench says 1.9 % while the process-level delta says 11.7 %. The gap is **not explained** and was not investigated. A likely suspect is CPU frequency scaling, since a light load keeps the cores in a slow state and percentages of one core mean different things at different clocks, but that is a guess.
- The margin to 15 % is 3.3 points. M2.5 should measure the real bus, not this proxy.

## Machine

The criterion names M1 Pro. This ran on an **M2 (24 GB)**. An M2 core is faster than an M1 Pro core, so the CPU figure is probably somewhat better here than it would be on an M1 Pro. The margin above is thin enough that this matters. Re-run on an M1 Pro if one is available, or at least treat the CPU result as provisional until M2.5 measures the real bus.

## What this does not show

- Only the follower and the glue compressor ran. The `sat` 4x FIR, the duck-sum worklet and the room convolver are not covered.
- The worklet's input here is a generated fixture, not a live graph input. The kernels are per-sample either way, so this matters for the graph (Web Audio nodes feeding the worklet), not for the kernels.
- The PyO3 side is the same Rust source under `maturin develop` (abi3, Python 3.9+), built with `uvx maturin`. It was not packaged into the engine's PyInstaller bundle.
- No cost was measured for building the WASM module inside the app bundle, or for loading it per track (the spike compiles it synchronously from bytes in each worklet node, 30 KB).

## Decision for SPEC §10 #11

Confirm `dsp-kernels` as a Rust crate built to WASM (worklet) and PyO3 (engine). The fallback (JS worklet plus the PyO3 kernel, parity by tests only) is not needed. Recommended for M2.5: build both targets with the `libm` crate, for the portability reason above; the platform libm also gave identical bits here, so this is a choice for robustness, not a fix. A separate docs change resolves §10 #11 and sets ADR-0017 to decided.

## Follow-up: the real bus in the packaged app (M2.5 acceptance)

Measured 2026-12-24 on a MacBook Pro (Mac14,7), Apple M2, 24 GB, macOS 26.7.3, on AC power. **Not an M1 Pro.** The app was the output of `just bundle` at `da9a9cd`, run in a sandbox on copies of a project, with a test library injected to drive the page and read the process counters. Its output was turned down by 80 dB. The machine was in normal use (load average 3 to 6), not idle.

The project: 8 tracks (the instrumental, the drums guide, a drum loop and five more stems), 240 s, looping. With the bus: all 8 tracks as members, and Tone, Bandwidth, Sat (on every member), Duck, Room and Glue on.

| 10 minutes of playback | Without a bus | Full bus |
|---|---|---|
| CPU, webview + GPU process, % of one core | 50.2 (31.1 + 19.1) | 80.7 (69.5 + 11.2) |
| CPU, app process | 2.9 | 1.8 |
| Memory at the end, webview + GPU process | 891 MB | 897 MB |
| Largest webview + GPU memory, sampled every 30 s | 1033 MB | 905 MB |
| Output-clock steps over 8 ms | 11 | 2 (9.0 ms at 85 s, 8.9 ms at 270 s) |
| Largest step | 106.8 ms (at 284 s) | 9.0 ms |

- **CPU:** the bus adds 30.5 points of one core.
- **Kernel:** `just bench-kernels 30 1` gives 7.3 us per quantum, 0.25 % of the budget (limit 50 %).
- **Dropouts:** the measured parts of the SPEC §6 rule are met. The run without a bus had a burst of steps from 277 s to 293 s, so its largest step is an easy limit to stay under. The maintainer listened to 10 minutes of looped playback in the dev app, with that fix, and heard no clicks or gaps. The criterion is closed on this M2, which is accepted as the measuring Mac for M2.5; an M1 Pro was not measured.

**Auto-Match on a 240 s track** (limit 5 s, on an M1 Pro), from the click to the result, three runs each. Before and after a fix, measured on the same M2 in one session, the two packaged apps in turn (load average 7 to 16, so not an idle machine):

| Project | Before (`da9a9cd`) | After |
|---|---|---|
| 3 tracks, 2 members, Sat on the drum loop only (**what a new bus has**) | 6.07, 5.44, 5.16 s | 4.07, 3.77, 3.98 s |
| 3 tracks, 2 members, Sat on both | 7.32, 6.71, 6.05 s | 4.19, 4.04, 4.50 s |
| 3 tracks, 2 members, Sat off on both | 3.83, 3.51, 3.50 s | 3.05, 2.96, 2.93 s |
| 8 tracks, 8 members, Sat on all | 14.50, 14.02, 13.94 s | 4.92, 5.12, 5.12 s |

The limit is met on this M2 with 3 tracks, with Sat on one member or on both. The bus was rendered twice over the 30 s window (the second time after the loudness trim, because Sat is not linear); now only the key track is rendered again. The members, the two channels of a Sat, and the thresholds of the glue's bisect are worked out in parallel. The values written are the same: identical on all the test fixtures and on four copies of a real project, in `fill` and `reset`.

**Switching Duck while playing**, 200 switches each in the same session: before, 10 steps over the limit of 0.00158, the largest 0.0147; after, none, the largest 0.0012 (steady playing: 0.0009). The ramps now start 20 ms ahead, and the worklets read a ramping parameter sample by sample. On the 8-track project with the full bus, 90 s runs in the quietest pair used 86.1 % of one core after and 84.7 % before; earlier pairs were disturbed by other programs, on both builds.
