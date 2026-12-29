#!/usr/bin/env node
// Main-thread microbench of the Hybrid Bus kernels (SPEC §4.8.13, §6 M2.5 "dropout evidence"):
// how much of a 128-frame quantum the glue compressor's WASM takes. Prints the number; nothing is
// asserted, it is a measurement for the reference Mac. Usage: node scripts/bench-kernels.mjs
// [seconds=10] [chains=1] [sampleRate=44100]   (`just bench-kernels` builds the WASM first).
// The real bus has one glue compressor; chains > 1 reproduces Spike S6's 8 tracks.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const QUANTUM = 128;
const [seconds = 10, chains = 1, rate = 44_100] = process.argv.slice(2).map(Number);
const wasm = fileURLToPath(
  new URL("../target/wasm32-unknown-unknown/release/dsp_kernels.wasm", import.meta.url),
);
const { exports: k } = new WebAssembly.Instance(
  new WebAssembly.Module(readFileSync(wasm)),
  {},
);

// Kick-like bursts over hiss, as the spike used; the compressor works on every quantum.
const frames = Math.round(seconds * rate);
const fixture = Float32Array.from({ length: frames }, (_, i) => {
  const t = i % (rate / 2);
  return (
    0.9 * Math.exp(-t / 3000) * Math.sin((2 * Math.PI * 60 * t) / rate) +
    0.02 * Math.sin(i * 12.9898) * Math.cos(i * 78.233)
  );
});

const handles = Array.from({ length: chains }, () =>
  k.glue_new(rate, -20, 2, 6, 20, 200, 0, QUANTUM),
);
const planes = handles.map((h) => new Float32Array(k.memory.buffer, k.glue_planes(h), 2 * QUANTUM));

function pass() {
  for (let at = 0; at + QUANTUM <= frames; at += QUANTUM) {
    handles.forEach((h, c) => {
      const p = planes[c];
      p.set(fixture.subarray(at, at + QUANTUM), 0); // the copy in, as the worklet does
      p.set(fixture.subarray(at, at + QUANTUM), QUANTUM);
      k.glue_process(h, QUANTUM);
    });
  }
}

pass(); // warm up the JIT
const start = process.hrtime.bigint();
pass();
const ns = Number(process.hrtime.bigint() - start);
const quanta = Math.floor(frames / QUANTUM);
const us = ns / 1000 / quanta;
const budget = (QUANTUM / rate) * 1e6;
console.log(
  `glue kernel: ${us.toFixed(1)} us per ${QUANTUM}-frame quantum for ${chains} stereo chain(s) = ` +
    `${((us / budget) * 100).toFixed(2)} % of the ${budget.toFixed(0)} us budget ` +
    `(${quanta} quanta, ${rate} Hz, node ${process.version})`,
);
