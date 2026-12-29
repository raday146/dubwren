/// <reference types="node" />
/**
 * The glue compressor on the bus (SPEC §4.8.13) in headless Chromium: the WASM kernel in the
 * worklet against the PyO3 one bit for bit, the static soft-knee curve and the time constants as
 * the worklet plays them, parity with the engine's render, exact bypass (H5) and no latency (H4).
 * Synthetic audio only. The engine runs for real (`uv`, from `engine/`).
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test, type Page } from "@playwright/test";

import type { BusInsert, HybridBus, Track } from "../../contracts/src/project";
import type { StripSettings } from "../src/mix/graph";
import type { BusRender, BusScene } from "./busRender";
import { callEngine, document, readWav, track, writeWav } from "./engine";
import {
  channelsOf,
  RATE,
  residualDb,
  samples,
  type SignalSpec,
} from "./fixture";
import type { GlueSettings } from "./glueRender";

const FIR_D = 54; // ADR-0020: the sat slot's delay, which glue must not change

test.beforeEach(async ({ page }) => {
  await page.goto("/e2e/blank.html");
});

const GLUE: GlueSettings = {
  enabled: true,
  thresholdDb: -20,
  ratio: 2,
  kneeDb: 6,
  attackMs: 20,
  releaseMs: 200,
  makeupDb: 0,
  mixPct: 100,
};

async function renderGlue(
  page: Page,
  left: Float32Array,
  right: Float32Array,
  settings: GlueSettings,
): Promise<Float32Array[]> {
  const out = await page.evaluate(
    async ([l, r, s]) => {
      const module = "/e2e/glueRender.ts";
      const m = (await import(module)) as typeof import("./glueRender");
      return m.renderGlue(l as number[], r as number[], s as GlueSettings);
    },
    [Array.from(left), Array.from(right), settings] as const,
  );
  return out.map((c) => Float32Array.from(c));
}

/** A square wave of constant magnitude: the sample-peak detector's steady tone. */
function square(db: number, frames: number): Float32Array {
  const amp = 10 ** (db / 20);
  return Float32Array.from({ length: frames }, (_, i) =>
    Math.floor(i / 20) % 2 === 0 ? amp : -amp,
  );
}

/** Reduction over `frames` from `from`, in dB: the mean of output over input. */
function reductionDb(
  out: Float32Array,
  input: Float32Array,
  from: number,
  frames = 40,
): number {
  let sum = 0;
  for (let i = from; i < from + frames; i++) {
    sum += (out[i] as number) / (input[i] as number);
  }
  return -20 * Math.log10(sum / frames);
}

// --- WASM in the worklet against PyO3 ----------------------------------------------------------

/** The PyO3 kernel on the same samples, in the engine's own environment. */
function pyo3Glue(
  left: Float32Array,
  right: Float32Array,
  s: GlueSettings,
): Float32Array[] {
  const script = [
    "import sys, json, dsp_kernels",
    "p = json.loads(sys.argv[1]); raw = sys.stdin.buffer.read(); half = len(raw) // 2",
    "g = dsp_kernels.Glue(44100.0, p['thresholdDb'], p['ratio'], p['kneeDb'], p['attackMs'], p['releaseMs'], p['makeupDb'])",
    "l, r = g.process(raw[:half], raw[half:])",
    "sys.stdout.buffer.write(l + r)",
  ].join("\n");
  const run = spawnSync(
    "uv",
    [
      "run",
      "--frozen",
      "--no-dev",
      "--project",
      "../engine",
      "python",
      "-c",
      script,
      JSON.stringify(s),
    ],
    {
      input: Buffer.concat([
        Buffer.from(left.buffer),
        Buffer.from(right.buffer),
      ]),
      maxBuffer: 1 << 28,
      timeout: 240_000,
    },
  );
  if (run.status !== 0)
    throw new Error(`PyO3 glue failed: ${run.stderr.toString()}`);
  const all = new Float32Array(
    run.stdout.buffer.slice(
      run.stdout.byteOffset,
      run.stdout.byteOffset + run.stdout.length,
    ),
  );
  return [all.slice(0, left.length), all.slice(left.length)];
}

test("the worklet's WASM kernel gives the PyO3 kernel's bits", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const frames = 4 * RATE + 77; // not a whole number of quanta
  const noise = samples({ amp: 0.05, seed: 7 }, frames);
  const left = noise.map(
    (x, i) =>
      x +
      0.9 *
        Math.exp(-(i % 22_050) / 3_000) *
        Math.sin((2 * Math.PI * 60 * (i % 22_050)) / RATE),
  );
  const right = left.map((x) => 0.7 * x);
  const settings = {
    ...GLUE,
    thresholdDb: -24,
    ratio: 3,
    kneeDb: 8,
    attackMs: 12,
    releaseMs: 140,
    makeupDb: 1.5,
  };

  const [wl, wr] = await renderGlue(page, left, right, settings);
  const [pl, pr] = pyo3Glue(left, right, settings);

  expect(wl?.every((x, i) => Object.is(x, pl?.[i]))).toBe(true);
  expect(wr?.every((x, i) => Object.is(x, pr?.[i]))).toBe(true);
  expect(residualDb(left, wl as Float32Array)).toBeGreaterThan(-45); // the compressor acted
});

// --- The static curve and the time constants, as the worklet plays them ------------------------

test("a steady tone's gain reduction follows the static soft-knee curve within 0.1 dB", async ({
  page,
}) => {
  // Threshold -20, ratio 2, knee 6: hand-worked, 0.375 dB at the threshold, 5 dB at -10, 10 dB at 0.
  for (const [level, expected] of [
    [-40, 0],
    [-20, 0.375],
    [-17, 1.5],
    [-10, 5],
    [0, 10],
  ] as const) {
    const input = square(level, 2 * RATE);
    const [out] = await renderGlue(page, input, input, GLUE);
    expect(
      reductionDb(out as Float32Array, input, (3 * RATE) / 2),
      `${level} dB`,
    ).toBeCloseTo(expected, 1);
  }
});

test("attack and release follow their time constants after a step", async ({
  page,
}) => {
  const up = Float32Array.from([...square(-40, RATE), ...square(0, 2 * RATE)]);
  const [attack] = await renderGlue(page, up, up, GLUE);
  for (const tau of [1, 2]) {
    const at = RATE + Math.round(tau * 0.02 * RATE);
    expect(reductionDb(attack as Float32Array, up, at - 20)).toBeCloseTo(
      10 * (1 - Math.exp(-tau)),
      1,
    );
  }

  const down = Float32Array.from([
    ...square(0, 2 * RATE),
    ...square(-40, 2 * RATE),
  ]);
  const [release] = await renderGlue(page, down, down, GLUE);
  for (const tau of [1, 2]) {
    const at = 2 * RATE + Math.round(tau * 0.2 * RATE);
    expect(reductionDb(release as Float32Array, down, at - 20)).toBeCloseTo(
      10 * Math.exp(-tau),
      1,
    );
  }
});

// --- The bus: parity with the engine's render, exact bypass, no latency -------------------------

const SECONDS = 3;
const FRAMES = SECONDS * RATE;
const SIGNALS: Record<string, SignalSpec> = {
  a: { amp: 0.4, seed: 3 },
  b: { hz: 220, amp: 0.4, channels: 1 },
  c: { amp: 0.3, seed: 9 },
};
const TRACKS: Track[] = [
  track("a", { hpf: { enabled: true, freqHz: 80 }, pan: 0.2 }),
  track("b", { lpf: { enabled: true, freqHz: 5000 }, pan: -0.3, faderDb: -3 }),
  track("c", { kind: "aux", file: "layers/c.wav", trimDb: -4 }),
];
const strip = (t: Track): StripSettings => ({
  id: t.id,
  kind: t.kind,
  trimDb: t.trimDb,
  faderDb: t.faderDb,
  pan: t.pan,
  hpf: t.hpf,
  lpf: t.lpf,
  mute: t.mute,
  solo: t.solo,
});
const STRIPS = TRACKS.map(strip);
const sources = (): BusScene["sources"] =>
  Object.fromEntries(
    Object.entries(SIGNALS).map(([id, signal]) => [id, { signal }]),
  );

function busOf(
  inserts: Record<string, BusInsert>,
  glue: Partial<GlueSettings>,
): HybridBus {
  return {
    enabled: true,
    members: ["a"],
    keyTrackId: null,
    duckTargetIds: [],
    inserts,
    duck: {
      enabled: false,
      depthDb: 1.5,
      crossoverHz: 150,
      releaseMs: 120,
      lookaheadMs: 5,
    },
    room: { enabled: false, irId: "small-room-a", sends: {}, returnDb: 0 },
    glue: { ...GLUE, enabled: false, ...glue },
    touched: [],
    autoMatch: null,
  };
}

const ACTING = {
  enabled: true,
  thresholdDb: -30,
  ratio: 3,
  kneeDb: 6,
  attackMs: 10,
  releaseMs: 150,
  makeupDb: 2,
};
const SO_FAR: Record<string, BusInsert> = {
  a: {
    bandwidth: { enabled: true, freqHz: 8000, slope: 24 },
    tone: { enabled: true, lowGainDb: 3, highGainDb: -3 },
    autoGainDb: -3,
    balanceDb: 1,
    sat: { enabled: true, driveDb: 3, mixPct: 40 },
  },
};

async function renderBus(page: Page, scene: BusScene): Promise<BusRender> {
  return page.evaluate(async (scene) => {
    const module = "/e2e/busRender.ts";
    const m = (await import(module)) as typeof import("./busRender");
    return m.renderBus(scene);
  }, scene);
}

const trimmed = ({ out, latency }: BusRender): number[][] =>
  out.map((c) => c.slice(latency));

test("glue alone, and the whole bus so far, render as the engine's does, within −60 dBFS", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const buses: Record<string, HybridBus> = {
    "glue alone": busOf({}, ACTING),
    "the bus so far": busOf(SO_FAR, ACTING),
    "glue at 50 %": busOf({}, { ...ACTING, mixPct: 50 }),
  };
  const dir = mkdtempSync(join(tmpdir(), "dubwren-glue-"));
  for (const t of TRACKS)
    writeWav(
      join(dir, t.file),
      channelsOf(SIGNALS[t.id] as SignalSpec, FRAMES),
    );
  const names = Object.keys(buses);
  const results = callEngine(
    names.map((name, i) => ({
      method: "render.mix",
      params: {
        doc: { ...document(TRACKS, SECONDS), hybridBus: buses[name] },
        projectDir: dir,
        out: join(dir, `renders/${i}.wav`),
      },
    })),
  );

  for (const [i, name] of names.entries()) {
    const engine = readWav(results[i]?.path as string);
    const preview = trimmed(
      await renderBus(page, {
        seconds: SECONDS,
        tracks: STRIPS,
        sources: sources(),
        bus: buses[name] as HybridBus,
      }),
    );
    expect(residualDb(engine.flat(), preview.flat()), name).toBeLessThanOrEqual(
      -60,
    );
    // The compressor is heard in the engine's render (the 50 % blend less so).
    const rest = trimmed(
      await renderBus(page, {
        seconds: SECONDS,
        tracks: STRIPS,
        sources: sources(),
        bus: busOf(buses[name]?.inserts ?? {}, {}),
      }),
    );
    expect(residualDb(engine.flat(), rest.flat()), name).toBeGreaterThan(-45);
  }
});

test("glue disabled, or at 0 %, is the M2 mix after the D trim, within −120 dBFS", async ({
  page,
}) => {
  const scene = { seconds: 1, tracks: STRIPS, sources: sources() };
  const m2 = trimmed(await renderBus(page, { ...scene, bus: null }));
  for (const [name, bus] of Object.entries({
    disabled: busOf({}, { ...ACTING, enabled: false }),
    "mixPct 0": busOf({}, { ...ACTING, mixPct: 0 }),
  })) {
    const out = trimmed(await renderBus(page, { ...scene, bus }));
    expect(residualDb(m2.flat(), out.flat()), name).toBeLessThanOrEqual(-120);
  }
});

test("glue adds no latency: an impulse lands D samples late, as without it", async ({
  page,
}) => {
  const AT = 5000;
  const flat = [track("a"), track("b")];
  const peak = (x: number[]): number =>
    x.reduce(
      (best, v, i) => (Math.abs(v) > Math.abs(x[best] ?? 0) ? i : best),
      0,
    );
  for (const glue of [{ ...ACTING, enabled: false }, ACTING]) {
    const render = await renderBus(page, {
      seconds: 1,
      tracks: flat.map(strip),
      sources: { a: { impulses: [{ at: AT, amp: 0.5 }] }, b: { impulses: [] } },
      bus: busOf({}, glue),
    });
    expect(render.latency).toBe(FIR_D);
    expect(peak(render.out[0] as number[])).toBe(AT + FIR_D);
  }
});
