/// <reference types="node" />
/**
 * The duck in the mixer's graph (SPEC §4.8.13, H1, H2), in headless Chromium: the control file's
 * alignment to the sample across loop seams, exact bypass, and parity with the engine's render.
 * Synthetic audio only. The engine runs for real (`uv`, from `engine/`).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test, type Page } from "@playwright/test";

import type { BusInsert, HybridBus, Track } from "../../contracts/src/project";
import { listenTo } from "../src/loop/drumLoop";
import type { StripSettings } from "../src/mix/graph";
import type { DuckRender, DuckScene } from "./duckRender";
import { callEngine, document, readWav, track, writeWav } from "./engine";
import {
  channelsOf,
  RATE,
  residualDb,
  samples,
  type SignalSpec,
} from "./fixture";

test.beforeEach(async ({ page }) => {
  await page.goto("/e2e/blank.html");
});

async function renderDuck(page: Page, scene: DuckScene): Promise<DuckRender> {
  return page.evaluate(async (scene) => {
    const module = "/e2e/duckRender.ts";
    const m = (await import(module)) as typeof import("./duckRender");
    return m.renderDuck(scene);
  }, scene);
}

const trimmed = ({ out, latency }: DuckRender): number[][] =>
  out.map((c) => c.slice(latency));
const both = (c: number[][]): number[] => c.flat();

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

function busOf(
  duck: Partial<HybridBus["duck"]> = {},
  inserts: Record<string, BusInsert> = {},
): HybridBus {
  return {
    enabled: true,
    members: ["a"],
    keyTrackId: "k",
    duckTargetIds: ["a"],
    inserts,
    duck: {
      enabled: true,
      depthDb: 4,
      crossoverHz: 150,
      releaseMs: 120,
      lookaheadMs: 5,
      ...duck,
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
  };
}

// --- Alignment: the control file's step lands on the sample, across loop seams -----------------

const PERIOD = 4410; // 0.1 s: a whole number of the 20 Hz sine's cycles (2205 samples)
const OFFSET = 441;
const STEP_AT = 110; // a sine peak: (441 + 110) samples is a quarter cycle of 20 Hz
const FLAT = [track("a")];

test("the control curve starts at offset + index, and again at every loop seam, to the sample", async ({
  page,
}) => {
  const control = Array.from({ length: PERIOD }, (_, i) =>
    i >= STEP_AT ? 0.5 : 0,
  );
  const scene = {
    seconds: 0.5,
    tracks: FLAT.map(strip),
    sources: { a: { hz: 20, amp: 0.5 } as SignalSpec },
    control,
    offsetSec: OFFSET / RATE,
  };
  const ducked = trimmed(
    await renderDuck(page, { ...scene, bus: busOf({ depthDb: 4 }) }),
  );
  const plain = trimmed(
    await renderDuck(page, {
      ...scene,
      bus: busOf({ enabled: false }),
    }),
  );

  // y = x - c·LP(x): what the duck took off, per sample.
  const removed = (ducked[0] as number[]).map(
    (v, i) => ((plain[0] as number[])[i] ?? 0) - v,
  );
  const onsets = removed.flatMap((v, i) =>
    Math.abs(v) > 1e-3 && Math.abs(removed[i - 1] ?? 0) < 1e-6 ? [i] : [],
  );
  // The curve is on from index to the period's end, then off until the next index.
  const first = OFFSET + STEP_AT;
  expect(onsets.slice(0, 5)).toEqual(
    [0, 1, 2, 3, 4].map((n) => first + n * PERIOD),
  );
  for (let t = 0; t < first; t++) expect(removed[t], `t=${t}`).toBe(0);
});

// --- Exact bypass (H5): depthDb = 0 and a disabled duck ------------------------------------------

test("depthDb = 0, a disabled duck and a bus without the duck leave the target unchanged, within −120 dBFS", async ({
  page,
}) => {
  const noise = { hz: 80, amp: 0.4 }; // under the crossover, where the duck acts
  const scene = {
    seconds: 1,
    tracks: FLAT.map(strip),
    sources: { a: noise },
    offsetSec: 0,
  };
  // A real duck's control, so that only the switch keeps it out of the sound.
  const loud = Array.from({ length: 2205 }, (_, i) =>
    i % 700 < 300 ? 0.37 : 0,
  );
  const none = Array.from({ length: 2205 }, () => 0);
  const reference = trimmed(
    await renderDuck(page, {
      ...scene,
      bus: busOf({ enabled: false }),
      control: loud,
    }),
  );
  const cases: Record<string, DuckScene> = {
    "depthDb = 0 (an all-zero control file)": {
      ...scene,
      bus: busOf({ depthDb: 0 }),
      control: none,
    },
    "duck disabled, control playing": {
      ...scene,
      bus: busOf({ enabled: false }),
      control: loud,
    },
    "bus disabled, control playing": {
      ...scene,
      bus: { ...busOf(), enabled: false },
      control: loud,
    },
    "not a duck target": {
      ...scene,
      bus: { ...busOf(), duckTargetIds: [] },
      control: loud,
    },
  };
  for (const [name, c] of Object.entries(cases)) {
    const out = trimmed(await renderDuck(page, c));
    expect(residualDb(both(reference), both(out)), name).toBeLessThanOrEqual(
      -120,
    );
  }
  // And the duck itself is not a no-op here.
  const ducked = trimmed(
    await renderDuck(page, { ...scene, bus: busOf(), control: loud }),
  );
  expect(residualDb(both(reference), both(ducked))).toBeGreaterThan(-30);
});

// --- The key track's gate: a loop that is not heard does not duck (§4.8.14) ----------------------

const GATED = [track("a"), track("g", { mute: true }), track("k")].map(strip);
/** A real duck's control, as in the bypass test: 0.1 s of it, repeating. */
const PULSES = Array.from({ length: PERIOD }, (_, i) =>
  i % 1400 < 600 ? 0.37 : 0,
);

test("a muted key track, or a solo elsewhere, does not duck; a soloed one that is muted does", async ({
  page,
}) => {
  const render = async (
    change: Partial<Record<string, Partial<StripSettings>>>,
    bus = busOf(),
  ): Promise<number[]> =>
    both(
      trimmed(
        await renderDuck(page, {
          seconds: 1,
          tracks: GATED.map((t) => ({ ...t, ...change[t.id] })),
          sources: { a: { hz: 70, amp: 0.4 } },
          bus,
          control: PULSES,
          offsetSec: 0,
        }),
      ),
    );
  const plain = await render(
    {},
    { ...busOf(), keyTrackId: null, duckTargetIds: [] },
  );
  for (const silent of [{ k: { mute: true } }, { a: { solo: true } }]) {
    // Not one bit of difference.
    expect(residualDb(plain, await render(silent))).toBe(-Infinity);
  }
  const soloed = { a: { solo: true }, k: { solo: true, mute: true } };
  expect(residualDb(plain, await render(soloed))).toBeGreaterThan(-30);
  expect(residualDb(plain, await render({}))).toBeGreaterThan(-30);
});

test("Guide | Loop during playback takes the duck out and brings it back over 10 ms, without a click", async ({
  page,
}) => {
  const scene: DuckScene = {
    seconds: 1.5,
    tracks: GATED,
    sources: { a: { hz: 70, amp: 0.4 } },
    bus: busOf(),
    // Steady, so that a step in the sound can only come from the switch.
    control: Array.from({ length: PERIOD }, () => 0.37),
    offsetSec: 0,
  };
  const [guideAt, loopAt] = [0.5, 1];
  const left = async (s: DuckScene): Promise<number[]> =>
    (await renderDuck(page, s)).out[0] as number[];
  const { latency } = await renderDuck(page, { ...scene, seconds: 0.1 });
  const ducked = await left(scene);
  const plain = await left({ ...scene, bus: busOf({ enabled: false }) });
  const out = await left({
    ...scene,
    updates: [
      { at: guideAt, tracks: listenTo(GATED, "g", "k", "guide") },
      { at: loopAt, tracks: listenTo(GATED, "g", "k", "loop") },
    ],
  });
  /** The switch lands on a render quantum and is D behind; the 10 ms ramp starts 20 ms later. */
  const settled = (sec: number): number =>
    Math.round((sec + 0.02 + 0.01) * RATE) + 128 + latency;
  const at = (sec: number): number => Math.floor(sec * RATE);
  const span = (y: number[], from: number, to: number) => y.slice(from, to);
  const close = (a: number[], b: number[], from: number, to: number) =>
    residualDb(span(a, from, to), span(b, from, to));
  expect(close(out, ducked, 0, at(guideAt))).toBeLessThanOrEqual(-120);
  expect(close(out, plain, settled(guideAt), at(loopAt))).toBeLessThanOrEqual(
    -120,
  );
  expect(close(out, ducked, settled(loopAt), out.length)).toBeLessThanOrEqual(
    -120,
  );
  expect(close(ducked, plain, 0, out.length)).toBeGreaterThan(-30);
  // What the switch adds moves by no more than a 10 ms ramp of it does.
  const taken = out.map((v, i) => (plain[i] ?? 0) - v);
  const whole = Math.max(
    ...ducked.map((v, i) => Math.abs((plain[i] ?? 0) - v)).slice(at(0.2)),
  );
  const steps = taken.map((v, i) => Math.abs(v - (taken[i - 1] ?? 0)));
  const sine = whole * ((2 * Math.PI * 70) / RATE);
  expect(Math.max(...steps.slice(at(0.2)))).toBeLessThanOrEqual(
    (whole / (0.01 * RATE) + sine) * 1.01,
  );
});

// --- Parity with the engine's render ------------------------------------------------------------

const SECONDS = 3;
const FRAMES = SECONDS * RATE;
/** The key track's placement (§4.8.14): an alignment's lag plus the user's nudge. */
const LAG_SEC = 0.1063;
const NUDGE_MS = 17;
const KEY_OFFSET_SEC = LAG_SEC + NUDGE_MS / 1000;
const TRACKS: Track[] = [
  track("a", { hpf: { enabled: true, freqHz: 80 }, pan: 0.2 }),
  track("b", { pan: -0.3 }),
  track("k", {
    kind: "aux",
    file: "layers/k.wav",
    offsetSec: KEY_OFFSET_SEC,
    loop: { enabled: true, startSec: 0.5, endSec: 1.5 },
    drumLoop: {
      guideTrackId: "guide",
      align: {
        lagSec: LAG_SEC,
        confidence: 0.9,
        method: "manual",
        alternatives: [LAG_SEC],
      },
      nudgeMs: NUDGE_MS,
      seam: { mode: "fade", samples: 220 },
    },
  }),
];
const SIGNALS: Record<string, SignalSpec> = {
  a: { hz: 70, amp: 0.4 }, // under the crossover, where the duck acts
  b: { hz: 220, amp: 0.3, channels: 1 },
};

/**
 * Four 60 Hz kicks a second over two seconds of file (a loop region of one second), on noise that
 * the high shelf and the low-pass act on.
 */
function keyFile(): Float32Array[] {
  const x = samples({ amp: 0.1, seed: 5 }, 2 * RATE);
  for (let beat = 0; beat < 8; beat++) {
    for (let i = 0; i < 6000; i++) {
      const t = i / RATE;
      const at = beat * (RATE / 4) + i;
      x[at] =
        (x[at] ?? 0) + 0.6 * Math.sin(2 * Math.PI * 60 * t) * Math.exp(-t * 35);
    }
  }
  return [x, x];
}

const FULL: Record<string, BusInsert> = {
  a: {
    bandwidth: { enabled: true, freqHz: 8000, slope: 24 },
    tone: { enabled: true, lowGainDb: 3, highGainDb: -3 },
    autoGainDb: -3,
    balanceDb: 1,
    sat: { enabled: true, driveDb: 3, mixPct: 40 },
  },
};

/** The engine's loop, control file and render of each bus, over the files of these tracks. */
function engineRenders(
  buses: Record<string, HybridBus>,
  tracks: Track[] = TRACKS,
): {
  loop: number[][];
  control: number[];
  periodSamples: number;
  renders: Record<string, number[][]>;
} {
  const dir = mkdtempSync(join(tmpdir(), "dubwren-duck-"));
  for (const t of TRACKS.filter((t) => t.id in SIGNALS)) {
    writeWav(
      join(dir, t.file),
      channelsOf(SIGNALS[t.id] as SignalSpec, FRAMES),
    );
  }
  writeWav(join(dir, "layers/k.wav"), keyFile());

  const doc = (bus: HybridBus): Record<string, unknown> => ({
    ...document(tracks, SECONDS),
    hybridBus: bus,
  });
  const names = Object.keys(buses);
  const results = callEngine([
    {
      method: "layer.buildLoop",
      params: {
        doc: doc(busOf()),
        trackId: "k",
        projectDir: dir,
        outDir: join(dir, "cache/loops"),
      },
    },
    {
      method: "hybrid.buildControl",
      params: {
        doc: doc(busOf()),
        trackId: "k",
        projectDir: dir,
        outDir: join(dir, "cache/control"),
      },
    },
    ...names.map((name, i) => ({
      method: "render.mix",
      params: {
        doc: doc(buses[name] as HybridBus),
        projectDir: dir,
        out: join(dir, `renders/${i}.wav`),
      },
    })),
  ]);
  const [control] = readWav(results[1]?.controlFile as string);
  return {
    loop: readWav(results[0]?.loopFile as string),
    control: control as number[],
    periodSamples: results[1]?.periodSamples as number,
    renders: Object.fromEntries(
      names.map((name, i) => [name, readWav(results[2 + i]?.path as string)]),
    ),
  };
}

test("the duck alone, and the bus so far with it, render as the engine's do, within −60 dBFS", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const buses: Record<string, HybridBus> = {
    plain: busOf({ enabled: false }),
    "the duck alone": busOf(),
    "the bus so far": busOf({}, FULL),
  };
  const { loop, control, periodSamples, renders } = engineRenders(buses);
  expect(control).toHaveLength(periodSamples);

  for (const [name, bus] of Object.entries(buses)) {
    const preview = trimmed(
      await renderDuck(page, {
        seconds: SECONDS,
        tracks: TRACKS.map(strip),
        sources: SIGNALS,
        bus,
        key: { id: "k", period: loop },
        control,
        offsetSec: KEY_OFFSET_SEC,
      }),
    );
    const expected = renders[name] as number[][];
    expect(preview[0], name).toHaveLength(FRAMES);
    expect(residualDb(both(expected), both(preview)), name).toBeLessThanOrEqual(
      -60,
    );
  }
  // The duck is heard in the engine's render: the test is not comparing two silences.
  expect(
    residualDb(
      both(renders["plain"] as number[][]),
      both(renders["the duck alone"] as number[][]),
    ),
  ).toBeGreaterThan(-30);
});

// --- The full bus: every module on, the key track a member, lag plus nudge -----------------------

const SAT = { enabled: true, driveDb: 6, mixPct: 60 };
const FULL_BUS: HybridBus = {
  ...busOf({}, { a: { sat: SAT }, k: { ...FULL.a, sat: SAT } }),
  members: ["a", "k"], // `b` keeps the M2 route
  room: {
    enabled: true,
    irId: "small-room-b",
    sends: { a: -9, k: -9 },
    returnDb: -3,
  },
  glue: {
    enabled: true,
    thresholdDb: -30,
    ratio: 4,
    kneeDb: 6,
    attackMs: 5,
    releaseMs: 100,
    makeupDb: 2,
    mixPct: 100,
  },
};

/** `FULL_BUS` with the key track's insert changed. */
const withKey = (change: Partial<BusInsert>): HybridBus => ({
  ...FULL_BUS,
  inserts: {
    ...FULL_BUS.inserts,
    k: { ...FULL_BUS.inserts.k, ...change },
  },
});

/** The preview of the fixture under `bus`, from the engine's loop and control files. */
async function previewOf(
  page: Page,
  bus: HybridBus,
  { loop, control }: { loop: number[][]; control: number[] },
  offsetSec = KEY_OFFSET_SEC,
  tracks = TRACKS,
): Promise<number[]> {
  return both(
    trimmed(
      await renderDuck(page, {
        seconds: SECONDS,
        tracks: tracks.map(strip),
        sources: SIGNALS,
        bus,
        key: { id: "k", period: loop },
        control,
        offsetSec,
      }),
    ),
  );
}

test("the full bus, with a lag and a nudge, renders as the engine's does, within −60 dBFS", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const files = engineRenders({ full: FULL_BUS });
  const expected = both(files.renders.full as number[][]);
  const preview = await previewOf(page, FULL_BUS, files);
  expect(preview).toHaveLength(2 * FRAMES);
  expect(residualDb(expected, preview)).toBeLessThanOrEqual(-60);
  // The test hears a key track that is 1 ms late.
  const late = await previewOf(page, FULL_BUS, files, KEY_OFFSET_SEC + 0.001);
  expect(residualDb(expected, late)).toBeGreaterThan(-60);
});

test("the full bus with the loop muted renders as the engine's does, within −60 dBFS", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const muted = TRACKS.map((t) => (t.id === "k" ? { ...t, mute: true } : t));
  const files = engineRenders({ full: FULL_BUS }, muted);
  const expected = both(files.renders.full as number[][]);
  const preview = await previewOf(page, FULL_BUS, files, undefined, muted);
  expect(residualDb(expected, preview)).toBeLessThanOrEqual(-60);
});

test("each row of the full bus, switched off, is exactly the bus without that module, within −120 dBFS", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const full = FULL_BUS.inserts.k as Required<BusInsert>;
  const off = <T extends object>(module: T) => ({ ...module, enabled: false });
  const without = (name: keyof BusInsert): HybridBus =>
    withKey({ [name]: undefined });
  /** Per row: the row switched off, and a bus that never had the module. */
  const rows: Record<string, [HybridBus, HybridBus]> = {
    bandwidth: [
      withKey({ bandwidth: off(full.bandwidth) }),
      without("bandwidth"),
    ],
    tone: [withKey({ tone: off(full.tone) }), without("tone")],
    sat: [withKey({ sat: off(full.sat) }), without("sat")],
    duck: [
      { ...FULL_BUS, duck: off(FULL_BUS.duck) },
      { ...FULL_BUS, duckTargetIds: [] },
    ],
    room: [
      { ...FULL_BUS, room: off(FULL_BUS.room) },
      { ...FULL_BUS, room: { ...FULL_BUS.room, sends: {} } },
    ],
    glue: [
      { ...FULL_BUS, glue: off(FULL_BUS.glue) },
      { ...FULL_BUS, glue: { ...FULL_BUS.glue, mixPct: 0 } },
    ],
  };
  const allOff: HybridBus = {
    ...FULL_BUS,
    inserts: {
      a: { sat: off(full.sat) },
      k: {
        bandwidth: off(full.bandwidth),
        tone: off(full.tone),
        autoGainDb: 0,
        balanceDb: 0,
        sat: off(full.sat),
      },
    },
    duck: off(FULL_BUS.duck),
    room: off(FULL_BUS.room),
    glue: off(FULL_BUS.glue),
  };
  const files = engineRenders({ allOff });

  const on = await previewOf(page, FULL_BUS, files);
  for (const [name, [switchedOff, never]] of Object.entries(rows)) {
    const out = await previewOf(page, switchedOff, files);
    const reference = await previewOf(page, never, files);
    expect(residualDb(reference, out), name).toBeLessThanOrEqual(-120);
    // And the row was in the sound while it was on.
    expect(residualDb(on, out), name).toBeGreaterThan(-60);
  }

  // Every row off is the M2 mix (a bus that is off), in the preview and in the render.
  const m2 = await previewOf(page, { ...FULL_BUS, enabled: false }, files);
  const none = await previewOf(page, allOff, files);
  expect(residualDb(m2, none)).toBeLessThanOrEqual(-120);
  const rendered = both(files.renders.allOff as number[][]);
  expect(residualDb(rendered, none)).toBeLessThanOrEqual(-60);
});
