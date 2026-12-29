/// <reference types="node" />
/**
 * The Hybrid Bus core in the mixer's graph (SPEC §4.8.13, ADR-0020), in headless Chromium: parity
 * with the engine's render, exact bypass (H5), the constant latency D (H4), and the worklet
 * infrastructure. Synthetic audio only. The engine runs for real (`uv`, from `engine/`).
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test, type Page } from "@playwright/test";

import type { BusInsert, HybridBus, Track } from "../../contracts/src/project";
import type { StripSettings } from "../src/mix/graph";
import type { BusRender, BusScene, BusSource } from "./busRender";
import { callEngine, document, readWav, track, writeWav } from "./engine";
import { channelsOf, RATE, residualDb, type SignalSpec } from "./fixture";

const FIR = JSON.parse(
  readFileSync(
    new URL("../../contracts/dsp/os4x_fir.json", import.meta.url),
    "utf8",
  ),
) as { delayBaseSamples: number };
const D = FIR.delayBaseSamples;

test.beforeEach(async ({ page }) => {
  await page.goto("/e2e/blank.html");
});

async function renderBus(page: Page, scene: BusScene): Promise<BusRender> {
  return page.evaluate(async (scene) => {
    const module = "/e2e/busRender.ts";
    const m = (await import(module)) as typeof import("./busRender");
    return m.renderBus(scene);
  }, scene);
}

/** What a render makes of the song: D leading frames trimmed. */
const trimmed = ({ out, latency }: BusRender): number[][] =>
  out.map((c) => c.slice(latency));
const both = (c: number[][]): number[] => c.flat();

// --- Fixtures ------------------------------------------------------------------------------

const SECONDS = 3;
const FRAMES = SECONDS * RATE;

/** `a` is the bus member, `b` a stem outside it, `c` an aux layer outside it. */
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

function busOf(
  inserts: Record<string, BusInsert> = {},
  over: Partial<HybridBus> = {},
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
    glue: {
      enabled: false,
      thresholdDb: -18,
      ratio: 2,
      kneeDb: 6,
      attackMs: 20,
      releaseMs: 200,
      makeupDb: 0,
      mixPct: 100,
    },
    touched: [],
    autoMatch: null,
    ...over,
  };
}

const SAT = { enabled: true, driveDb: 6, mixPct: 60 };
const BANDWIDTH_24 = { enabled: true, freqHz: 8000, slope: 24 as const };
const TONE = { enabled: true, lowGainDb: 3, highGainDb: -3 };

// --- Parity with the engine's render ---------------------------------------------------------

const MODULES: Record<string, BusInsert> = {
  "bandwidth, 24 dB/oct": { bandwidth: BANDWIDTH_24 },
  "bandwidth, 12 dB/oct": {
    bandwidth: { enabled: true, freqHz: 12_000, slope: 12 },
  },
  tone: { tone: TONE },
  "autoGain and balance": { autoGainDb: 4, balanceDb: -2 },
  sat: { sat: SAT },
  "the whole bus so far": {
    bandwidth: { enabled: true, freqHz: 8000, slope: 24 },
    tone: TONE,
    autoGainDb: -3,
    balanceDb: 1,
    sat: { enabled: true, driveDb: 3, mixPct: 40 },
  },
};

/** The engine's mix of the fixture under each bus, one engine process for all. */
function engineMixes(
  buses: Record<string, HybridBus>,
): Record<string, number[][]> {
  const dir = mkdtempSync(join(tmpdir(), "dubwren-bus-"));
  for (const t of TRACKS) {
    writeWav(
      join(dir, t.file),
      channelsOf(SIGNALS[t.id] as SignalSpec, FRAMES),
    );
  }
  const names = Object.keys(buses);
  const results = callEngine(
    names.map((name) => ({
      method: "render.mix",
      params: {
        doc: {
          ...document(TRACKS, SECONDS),
          hybridBus: buses[name],
        },
        projectDir: dir,
        out: join(dir, `renders/${names.indexOf(name)}.wav`),
      },
    })),
  );
  return Object.fromEntries(
    names.map((name, i) => [name, readWav(results[i]?.path as string)]),
  );
}

const sources = (): Record<string, BusSource> =>
  Object.fromEntries(
    Object.entries(SIGNALS).map(([id, signal]) => [id, { signal }]),
  );

test("each module alone, and the bus so far, render as the engine's does, within −60 dBFS", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const buses: Record<string, HybridBus> = {
    rest: busOf(),
    ...Object.fromEntries(
      Object.entries(MODULES).map(([name, insert]) => [
        name,
        busOf({ a: insert }),
      ]),
    ),
  };
  const engine = engineMixes(buses);
  const rest = engine.rest as number[][];

  for (const [name, bus] of Object.entries(buses)) {
    const preview = trimmed(
      await renderBus(page, {
        seconds: SECONDS,
        tracks: STRIPS,
        sources: sources(),
        bus,
      }),
    );
    const expected = engine[name] as number[][];
    expect(preview[0], name).toHaveLength(FRAMES);
    expect(residualDb(both(expected), both(preview)), name).toBeLessThanOrEqual(
      -60,
    );
    // The module is heard in the engine's render: the test is not comparing two silences.
    if (name !== "rest") {
      expect(residualDb(both(expected), both(rest)), name).toBeGreaterThan(-45);
    }
  }
});

// --- Exact bypass (H5) -----------------------------------------------------------------------

const BYPASSED: Record<string, HybridBus> = {
  "bus disabled": busOf(
    { a: { autoGainDb: 6, tone: TONE, sat: SAT, bandwidth: BANDWIDTH_24 } },
    { enabled: false },
  ),
  "every module bypassed": busOf({
    a: {
      bandwidth: { ...BANDWIDTH_24, enabled: false },
      tone: { ...TONE, enabled: false },
      autoGainDb: 0,
      balanceDb: 0,
      sat: { ...SAT, enabled: false },
    },
  }),
  "a bandwidth with no frequency": busOf({
    a: { bandwidth: { enabled: true, freqHz: null, slope: 24 } },
  }),
  "no inserts at all": busOf({}, { members: ["a", "b", "c"] }),
};

test("a bypassed bus gives the M2 mix after the D trim, within −120 dBFS", async ({
  page,
}) => {
  const scene = { seconds: 1, tracks: STRIPS, sources: sources() };
  const m2 = trimmed(await renderBus(page, { ...scene, bus: null }));
  for (const [name, bus] of Object.entries(BYPASSED)) {
    const out = trimmed(await renderBus(page, { ...scene, bus }));
    expect(out[0], name).toHaveLength(RATE);
    expect(residualDb(both(m2), both(out)), name).toBeLessThanOrEqual(-120);
  }
});

// --- Latency (H4) ----------------------------------------------------------------------------

const AT = 5000;
/** Flat strips: a filter's own impulse response would peak a sample late. */
const FLAT = [track("a"), track("b")];

/** The frame of the largest sample of the left channel. */
function peakAt(samples: number[], from = 0, to = samples.length): number {
  let at = from;
  for (let i = from; i < to; i++) {
    if (Math.abs(samples[i] ?? 0) > Math.abs(samples[at] ?? 0)) at = i;
  }
  return at;
}

const LATENCY_BUS = busOf({
  a: { sat: { enabled: true, driveDb: 3, mixPct: 60 }, autoGainDb: 2 },
});

test("an impulse on a member and on a non-member lands on the same output sample, in preview and in render", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const impulse = (): Float32Array => {
    const x = new Float32Array(RATE);
    x[AT] = 0.5;
    return x;
  };
  // The render: one project per impulse, so each is measured alone.
  const dirs = ["a", "b"].map((who) => {
    const dir = mkdtempSync(join(tmpdir(), `dubwren-bus-${who}-`));
    for (const t of FLAT) {
      const x = t.id === who ? impulse() : new Float32Array(RATE);
      writeWav(join(dir, t.file), [x, x]);
    }
    return dir;
  });
  const results = callEngine(
    dirs.map((dir) => ({
      method: "render.mix",
      params: {
        doc: { ...document(FLAT, 1), hybridBus: LATENCY_BUS },
        projectDir: dir,
        out: join(dir, "renders/mix.wav"),
      },
    })),
  );
  for (const result of results) {
    const [left] = readWav(result.path as string);
    // D is trimmed: the impulse is on the sample it was put on.
    expect(peakAt(left as number[])).toBe(AT);
  }

  for (const who of ["a", "b"]) {
    const preview = await renderBus(page, {
      seconds: 1,
      tracks: FLAT.map(strip),
      sources: {
        a: { impulses: who === "a" ? [{ at: AT, amp: 0.5 }] : [] },
        b: { impulses: who === "b" ? [{ at: AT, amp: 0.5 }] : [] },
      },
      bus: LATENCY_BUS,
    });
    // Untrimmed, the graph is D late, members and non-members alike.
    expect(peakAt(preview.out[0] as number[]), who).toBe(AT + D);
    expect(peakAt(trimmed(preview)[0] as number[]), who).toBe(AT);
  }
});

test("toggling the bus or a module while playing does not shift timing", async ({
  page,
}) => {
  const impulses = [0.1, 0.3, 0.5, 0.7, 0.9].map((s) => ({
    at: Math.round(s * RATE),
    amp: 0.5,
  }));
  const withInsert = (insert: BusInsert, over: Partial<HybridBus> = {}) =>
    busOf({ a: { ...insert, autoGainDb: 2 } }, over);
  const on = { sat: SAT, tone: TONE };
  const render = await renderBus(page, {
    seconds: 1,
    tracks: FLAT.map(strip),
    sources: { a: { impulses }, b: { impulses: [] } },
    bus: withInsert(on),
    changes: [
      {
        at: 0.2,
        bus: withInsert({ ...on, tone: { ...TONE, enabled: false } }),
      },
      {
        at: 0.4,
        bus: withInsert({ tone: TONE, sat: { ...SAT, enabled: false } }),
      },
      { at: 0.6, bus: withInsert(on, { enabled: false }) },
      { at: 0.8, bus: withInsert(on) },
    ],
  });
  const left = render.out[0] as number[];
  for (const { at } of impulses) {
    expect(peakAt(left, at, at + 400)).toBe(at + D);
  }
});

test("before the worklet has loaded, the graph already has D", async ({
  page,
}) => {
  // Members play as non-members until the bus is there; D must not appear later (H4).
  const render = await renderBus(page, {
    seconds: 1,
    tracks: FLAT.map(strip),
    sources: {
      a: { impulses: [{ at: AT, amp: 0.5 }] },
      b: { impulses: [] },
    },
    bus: LATENCY_BUS,
    neverLoads: true,
  });
  expect(render.latency).toBe(D);
  expect(peakAt(render.out[0] as number[])).toBe(AT + D);
});

test("a project without a bus has no D", async ({ page }) => {
  const render = await renderBus(page, {
    seconds: 1,
    tracks: FLAT.map(strip),
    sources: {
      a: { impulses: [{ at: AT, amp: 0.5 }] },
      b: { impulses: [] },
    },
    bus: null,
  });
  expect(render.latency).toBe(0);
  expect(render.out[0]).toHaveLength(RATE);
  expect(peakAt(render.out[0] as number[])).toBe(AT);
});

// --- The worklet infrastructure --------------------------------------------------------------

/** (module (func (export "add") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add)) */
const ADD_WASM = [
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x07, 0x01, 0x60, 0x02,
  0x7f, 0x7f, 0x01, 0x7f, 0x03, 0x02, 0x01, 0x00, 0x07, 0x07, 0x01, 0x03, 0x61,
  0x64, 0x64, 0x00, 0x00, 0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01,
  0x6a, 0x0b,
];

test("a WebAssembly module compiles inside the worklet scope and answers messages", async ({
  page,
}) => {
  const answer = await page.evaluate(async (bytes) => {
    const module = "/e2e/busRender.ts";
    const m = (await import(module)) as typeof import("./busRender");
    return m.callWasm(bytes, "add", [2, 3]);
  }, ADD_WASM);
  expect(answer).toEqual({ exports: ["add"], result: 5 });
});
