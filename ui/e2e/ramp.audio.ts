/**
 * The bus's shared fade (`ui/src/mix/params.ts`, SPEC §4.8.13), in headless Chromium: no jump when
 * the audio thread takes a change late, on its own and in every module that switches with it.
 */
import { expect, test, type Page } from "@playwright/test";

import type { BusInsert, HybridBus } from "../../contracts/src/project";
import type { StripSettings } from "../src/mix/graph";
import type { BusRender, BusScene } from "./busRender";
import type { DuckRender, DuckScene } from "./duckRender";
import { RATE } from "./fixture";
import type { RampScene } from "./rampRender";

test.beforeEach(async ({ page }) => {
  await page.goto("/e2e/blank.html");
});

const largest = (y: number[]): number =>
  y.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
const largestStep = (y: number[]): number =>
  largest(y.slice(1).map((v, i) => v - (y[i] ?? 0)));

// --- On its own ---------------------------------------------------------------------------------

async function renderRamp(page: Page, scene: RampScene): Promise<number[]> {
  return page.evaluate(async (scene) => {
    const module = "/e2e/rampRender.ts";
    const m = (await import(module)) as typeof import("./rampRender");
    return m.renderRamp(scene);
  }, scene);
}

/** What a 10 ms ramp from 0 to 1 moves in one sample. */
const SLOPE = 1 / (0.01 * RATE);

for (const lateBlocks of [0, 1, 5]) {
  test(`a ramp taken ${String(lateBlocks)} blocks late has no jump and ends exactly on its value`, async ({
    page,
  }) => {
    const y = await renderRamp(page, {
      seconds: 0.4,
      lateBlocks,
      changes: [
        { at: 0.1, values: [1] },
        { at: 0.2, values: [0] },
        { at: 0.3, values: [0.5] },
      ],
    });
    expect(largestStep(y)).toBeLessThanOrEqual(SLOPE * 1.01);
    const at = (sec: number): number | undefined => y[Math.round(sec * RATE)];
    expect([0.09, 0.19, 0.29, 0.39].map(at)).toEqual([0, 1, 0, 0.5]);
  });
}

test("a change during an earlier ramp goes on from the value being heard", async ({
  page,
}) => {
  // Every distance from a change to the next: before the ramp starts, inside it, and after it.
  for (const gap of [0.003, 0.012, 0.022, 0.026, 0.032]) {
    for (const lateBlocks of [0, 1]) {
      const y = await renderRamp(page, {
        seconds: 0.3,
        lateBlocks,
        changes: [
          { at: 0.1, values: [1] },
          { at: 0.1 + gap, values: [0.2] },
          { at: 0.1 + 2 * gap, values: [0.9, 0.7] },
        ],
      });
      const name = `gap ${String(gap)}, ${String(lateBlocks)} late`;
      expect(largestStep(y), name).toBeLessThanOrEqual(SLOPE * 1.01);
      expect(y.at(-1), name).toBeCloseTo(0.7, 6);
    }
  }
});

// --- In the bus's modules -----------------------------------------------------------------------

const strip = (id: string): StripSettings => ({
  id,
  kind: "stem",
  trimDb: 0,
  faderDb: 0,
  pan: 0,
  hpf: { enabled: false, freqHz: 20 },
  lpf: { enabled: false, freqHz: 20_000 },
  mute: false,
  solo: false,
});

function busOf(
  insert: BusInsert = {},
  over: Partial<HybridBus> = {},
): HybridBus {
  return {
    enabled: true,
    members: ["a"],
    keyTrackId: null,
    duckTargetIds: [],
    inserts: { a: insert },
    duck: {
      enabled: false,
      depthDb: 4,
      crossoverHz: 150,
      releaseMs: 120,
      lookaheadMs: 5,
    },
    room: {
      enabled: false,
      irId: "small-room-a",
      sends: { a: 0 },
      returnDb: 0,
    },
    glue: {
      enabled: false,
      thresholdDb: -30,
      ratio: 4,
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

const OFF = busOf();
const DUCK = { ...OFF, duckTargetIds: ["a"] };
const MODULES: Record<string, { hz: number; off: HybridBus; on: HybridBus }> = {
  // At 40 Hz a low-pass at 8 kHz changes nothing: this one needs a higher tone.
  bandwidth: {
    hz: 500,
    off: OFF,
    on: busOf({ bandwidth: { enabled: true, freqHz: 8000, slope: 24 } }),
  },
  tone: {
    hz: 40,
    off: OFF,
    on: busOf({ tone: { enabled: true, lowGainDb: 3, highGainDb: 0 } }),
  },
  gain: { hz: 40, off: OFF, on: busOf({ autoGainDb: 6 }) },
  sat: {
    hz: 40,
    off: OFF,
    on: busOf({ sat: { enabled: true, driveDb: 6, mixPct: 60 } }),
  },
  room: {
    hz: 40,
    off: OFF,
    on: { ...OFF, room: { ...OFF.room, enabled: true } },
  },
  glue: {
    hz: 40,
    off: OFF,
    on: { ...OFF, glue: { ...OFF.glue, enabled: true } },
  },
  "the glue's makeup": {
    hz: 40,
    off: { ...OFF, glue: { ...OFF.glue, enabled: true } },
    on: { ...OFF, glue: { ...OFF.glue, enabled: true, makeupDb: 6 } },
  },
  "the sat's drive": {
    hz: 40,
    off: busOf({ sat: { enabled: true, driveDb: 0, mixPct: 60 } }),
    on: busOf({ sat: { enabled: true, driveDb: 6, mixPct: 60 } }),
  },
  duck: {
    hz: 40,
    off: DUCK,
    on: { ...DUCK, duck: { ...DUCK.duck, enabled: true } },
  },
};

async function renderBus(page: Page, scene: BusScene): Promise<BusRender> {
  return page.evaluate(async (scene) => {
    const module = "/e2e/busRender.ts";
    const m = (await import(module)) as typeof import("./busRender");
    return m.renderBus(scene);
  }, scene);
}
async function renderDuck(page: Page, scene: DuckScene): Promise<DuckRender> {
  return page.evaluate(async (scene) => {
    const module = "/e2e/duckRender.ts";
    const m = (await import(module)) as typeof import("./duckRender");
    return m.renderDuck(scene);
  }, scene);
}

for (const [name, { hz, off, on }] of Object.entries(MODULES)) {
  test(`${name} switches off and on without a jump when the change is taken late`, async ({
    page,
  }) => {
    const signal = { hz, amp: 0.4 };
    const common = { seconds: 1, tracks: [strip("a")], lateBlocks: 4 };
    const play = async (
      bus: HybridBus,
      changes: { at: number; bus: HybridBus }[] = [],
    ): Promise<number[]> => {
      const { out } =
        name === "duck"
          ? await renderDuck(page, {
              ...common,
              sources: { a: signal },
              bus,
              control: Array.from({ length: 4410 }, () => 0.37),
              offsetSec: 0,
              updates: changes,
            })
          : await renderBus(page, {
              ...common,
              sources: { a: { signal } },
              bus,
              changes,
            });
      return out[0] as number[];
    };
    const never = await play(off);
    const always = await play(on);
    // Not a whole number of cycles apart, so that some switches meet the tone at its peak.
    const switched = await play(
      off,
      [0.3, 0.407, 0.513, 0.618, 0.724, 0.735, 0.83].map((at, i) => ({
        at,
        bus: i % 2 ? off : on,
      })),
    );
    const late = Math.round(0.25 * RATE); // the filters and the glue have settled
    const added = (y: number[]): number[] =>
      y.map((v, i) => v - (never[i] ?? 0)).slice(late);
    const whole = largest(added(always));
    expect(whole).toBeGreaterThan(0.005);
    // A jump: how far a sample is from where its neighbours' line puts it. A ramp's corner bends
    // by one sample's slope of what the module adds; a fade heard from its middle jumps by a part
    // of all of it. (The steps themselves say less: the room fades three gains in a row.)
    const jump = (y: number[]): number =>
      largest(y.slice(2).map((v, i) => v - 2 * (y[i + 1] ?? 0) + (y[i] ?? 0)));
    expect(jump(added(switched))).toBeLessThanOrEqual(
      1.5 * (whole * SLOPE + jump(added(always))),
    );
    expect(largest(added(switched))).toBeGreaterThan(0.8 * whole);
  });
}
