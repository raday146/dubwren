/// <reference types="node" />
/**
 * The Hybrid Bus room in the mixer's graph (SPEC §4.8.13), in headless Chromium: parity with the
 * engine's render (`ConvolverNode`, `normalize = false`, vs FFT convolution), an impulse through a
 * send returning the IR on the same sample as the dry path, a `null` send and a disabled room
 * adding exactly nothing, and the browser's stereo channel mapping (the ⚠ in §4.8.13). Synthetic
 * audio only. The engine runs for real (`uv`, from `engine/`).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test, type Page } from "@playwright/test";

import type { BusInsert, HybridBus, Track } from "../../contracts/src/project";
import type { StripSettings } from "../src/mix/graph";
import type { BusRender, BusScene } from "./busRender";
import { callEngine, document, readWav, track, writeWav } from "./engine";
import { channelsOf, RATE, residualDb, type SignalSpec } from "./fixture";
import type { Impulse, RoomScene } from "./roomRender";

const ROOT = new URL("../../", import.meta.url);
const irOf = (id: string): number[][] =>
  readWav(new URL(`resources/ir/${id}.wav`, ROOT).pathname);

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

async function renderRoom(page: Page, scene: RoomScene): Promise<number[][]> {
  return page.evaluate(async (scene) => {
    const module = "/e2e/roomRender.ts";
    const m = (await import(module)) as typeof import("./roomRender");
    return m.renderRoom(scene);
  }, scene);
}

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

type Room = HybridBus["room"];

function busOf(
  room: Partial<Room> = {},
  inserts: Record<string, BusInsert> = {},
  members = ["a", "b"],
): HybridBus {
  return {
    enabled: true,
    members,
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
    room: {
      enabled: true,
      irId: "small-room-a",
      sends: {},
      returnDb: 0,
      ...room,
    },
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

/** Direct convolution, one channel, cut to the length of `x`. */
function convolve(x: number[], h: number[]): number[] {
  const out = new Array<number>(x.length).fill(0);
  x.forEach((v, i) => {
    if (v === 0) return;
    const end = Math.min(h.length, x.length - i);
    for (let k = 0; k < end; k++)
      out[i + k] = (out[i + k] ?? 0) + v * (h[k] ?? 0);
  });
  return out;
}

const db = (x: number | null): number => (x === null ? 0 : 10 ** (x / 20));
const maxDiff = (a: number[], b: number[]): number =>
  a.reduce((m, v, i) => Math.max(m, Math.abs(v - (b[i] ?? 0))), 0);
const both = (c: number[][]): number[] => c.flat();
const trimmed = ({ out, latency }: BusRender): number[][] =>
  out.map((c) => c.slice(latency));

// --- Parity with the engine's render ---------------------------------------------------------

const SECONDS = 3;
const FRAMES = SECONDS * RATE;
const SIGNALS: Record<string, SignalSpec> = {
  a: { amp: 0.3, seed: 3 },
  b: { hz: 220, amp: 0.3, channels: 1 },
};
const TRACKS: Track[] = [
  track("a", { hpf: { enabled: true, freqHz: 80 }, pan: 0.2 }),
  track("b", { lpf: { enabled: true, freqHz: 5000 }, pan: -0.3, faderDb: -3 }),
];
const STRIPS = TRACKS.map(strip);

const SAT = { enabled: true, driveDb: 3, mixPct: 40 };
const WHOLE_BUS: Record<string, BusInsert> = {
  a: {
    bandwidth: { enabled: true, freqHz: 8000, slope: 24 },
    tone: { enabled: true, lowGainDb: 3, highGainDb: -3 },
    autoGainDb: -3,
    balanceDb: 1,
    sat: SAT,
  },
};

const BUSES: Record<string, HybridBus> = {
  rest: busOf({ enabled: false }),
  "room alone, small-room-a": busOf({ sends: { a: -6, b: -12 } }),
  "room alone, small-room-b, return −3 dB": busOf({
    irId: "small-room-b",
    sends: { a: -9, b: -6 },
    returnDb: -3,
  }),
  "room alone, booth, one member": busOf({
    irId: "booth",
    sends: { a: 0 },
    returnDb: 3,
  }),
  "a null send": busOf({ sends: { a: -6, b: null } }),
  "the whole bus so far": busOf({ sends: { a: -18, b: -18 } }, WHOLE_BUS),
  "the room's return into the glue": {
    ...busOf({ sends: { a: -6, b: -6 } }),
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
  },
};

test("the room alone, and the bus so far, render as the engine's does, within −60 dBFS", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const dir = mkdtempSync(join(tmpdir(), "dubwren-room-"));
  for (const t of TRACKS) {
    writeWav(
      join(dir, t.file),
      channelsOf(SIGNALS[t.id] as SignalSpec, FRAMES),
    );
  }
  const names = Object.keys(BUSES);
  const results = callEngine(
    names.map((name, i) => ({
      method: "render.mix",
      params: {
        doc: { ...document(TRACKS, SECONDS), hybridBus: BUSES[name] },
        projectDir: dir,
        out: join(dir, `renders/${String(i)}.wav`),
      },
    })),
  );
  const engine = Object.fromEntries(
    names.map((name, i) => [name, readWav(results[i]?.path as string)]),
  );
  const rest = engine.rest as number[][];

  for (const [name, bus] of Object.entries(BUSES)) {
    const preview = trimmed(
      await renderBus(page, {
        seconds: SECONDS,
        tracks: STRIPS,
        sources: Object.fromEntries(
          Object.entries(SIGNALS).map(([id, signal]) => [id, { signal }]),
        ),
        bus,
      }),
    );
    const expected = engine[name] as number[][];
    expect(preview[0], name).toHaveLength(FRAMES);
    expect(residualDb(both(expected), both(preview)), name).toBeLessThanOrEqual(
      -60,
    );
    // The room is heard in the engine's render: the test is not comparing two silences.
    if (name !== "rest" && !name.includes("whole bus")) {
      expect(residualDb(both(expected), both(rest)), name).toBeGreaterThan(-45);
    }
  }
});

// --- Impulses: alignment, exactness, channel mapping -----------------------------------------

const AT = 5000;
const FLAT = [track("a"), track("b")].map(strip);

async function impulseRoom(
  page: Page,
  room: Partial<Room>,
  impulses: Impulse[],
  over: Partial<HybridBus> = {},
): Promise<number[][]> {
  return renderRoom(page, {
    seconds: 1,
    tracks: FLAT,
    impulses: { a: impulses },
    bus: { ...busOf(room, {}, ["a"]), ...over },
  });
}

test("an impulse through a send returns the IR from the same sample as the dry path, on both channels", async ({
  page,
}) => {
  const sends = { a: -6 };
  const impulse = [{ at: AT, left: 0.5, right: 0.5 }];
  const ir = irOf("small-room-a");
  const dry = await impulseRoom(page, { enabled: false }, impulse);
  const wet = await impulseRoom(page, { sends }, impulse);

  const first = (ir[0] as number[]).findIndex((v) => v !== 0);
  for (const c of [0, 1]) {
    const dryC = dry[c] as number[];
    const added = (wet[c] as number[]).map((v, i) => v - (dryC[i] ?? 0));
    // The dry impulse and the IR's first tap: the room starts where the IR does, tap for tap.
    expect(dryC.findIndex((v) => Math.abs(v) > 0.4)).toBe(AT);
    expect(added.findIndex((v) => Math.abs(v) > 1e-7)).toBe(AT + first);
    const expected = convolve(dryC, ir[c] as number[]).map(
      (v) => v * db(sends.a),
    );
    expect(maxDiff(added, expected), `channel ${String(c)}`).toBeLessThan(1e-5);
  }
});

test("each channel goes through its own IR channel: left only comes back on the left, right only on the right", async ({
  page,
}) => {
  const ir = irOf("small-room-a");
  expect(ir[0]).not.toEqual(ir[1]);
  for (const [channel, impulse] of [
    [0, { at: AT, left: 0.5, right: 0 }],
    [1, { at: AT, left: 0, right: 0.5 }],
  ] as const) {
    const dry = await impulseRoom(page, { enabled: false }, [impulse]);
    const wet = await impulseRoom(page, { sends: { a: 0 } }, [impulse]);
    const added = [0, 1].map((c) =>
      (wet[c] as number[]).map((v, i) => v - ((dry[c] as number[])[i] ?? 0)),
    );
    const other = 1 - channel;
    // The panner's own bleed from one channel to the other is 1e-7; the room's would be IR-sized.
    expect(Math.max(...(added[other] as number[]).map(Math.abs))).toBeLessThan(
      1e-5,
    );
    const taps = (added[channel] as number[]).slice(AT, AT + ir.length);
    const wanted = (ir[channel] as number[]).map((v) => v * 0.5);
    expect(maxDiff(taps, wanted)).toBeLessThan(2e-3 * 0.5);
  }
});

test("a null send, an absent send, a disabled room and a disabled bus add exactly nothing (≤ −120 dBFS)", async ({
  page,
}) => {
  const impulse = [{ at: AT, left: 0.5, right: 0.25 }];
  const rest = await impulseRoom(page, { enabled: false }, impulse);
  const cases: Record<string, [Partial<Room>, Partial<HybridBus>]> = {
    "a null send": [{ sends: { a: null }, returnDb: 6 }, {}],
    "no send": [{ sends: {}, returnDb: 6 }, {}],
    "a non-member's send": [{ sends: { b: 0 } }, {}],
    "room disabled": [{ enabled: false, sends: { a: 0 }, returnDb: 6 }, {}],
    "bus disabled": [{ sends: { a: 0 } }, { enabled: false }],
  };
  for (const [name, [room, over]] of Object.entries(cases)) {
    const out = await impulseRoom(page, room, impulse, over);
    expect(residualDb(both(rest), both(out)), name).toBeLessThanOrEqual(-120);
  }
  // And the send does something: this is not comparing silences.
  const sent = await impulseRoom(page, { sends: { a: 0 } }, impulse);
  expect(residualDb(both(rest), both(sent))).toBeGreaterThan(-60);
});

test("switching the room on while playing starts it cleanly and moves nothing", async ({
  page,
}) => {
  const at = [0.05, 0.5].map((s) => Math.round(s * RATE));
  const sources = {
    a: { impulses: at.map((n) => ({ at: n, amp: 0.5 })) },
    b: { impulses: [] },
  };
  const scene = { seconds: 1, tracks: FLAT, sources };
  const on = busOf({ sends: { a: -6 } }, {}, ["a"]);
  const off = busOf({ enabled: false, sends: { a: -6 } }, {}, ["a"]);
  const [always, never, toggled] = await Promise.all(
    [
      { bus: on },
      { bus: off },
      { bus: off, changes: [{ at: 0.3, bus: on }] },
    ].map(async (s) => trimmed(await renderBus(page, { ...scene, ...s }))),
  );
  const from = (c: number[][] | undefined, a: number, b: number): number[] =>
    (c?.[0] ?? []).slice(a, b);
  const early = Math.round(0.3 * RATE);
  const late = Math.round(0.5 * RATE);
  // Before the switch it is the room off; after the ramp it is the room on, tap for tap.
  expect(
    residualDb(from(never, 0, early), from(toggled, 0, early)),
  ).toBeLessThan(-120);
  expect(
    residualDb(from(always, late, RATE), from(toggled, late, RATE)),
  ).toBeLessThanOrEqual(-120);
  expect(
    residualDb(from(never, late, RATE), from(always, late, RATE)),
  ).toBeGreaterThan(-60);
});
