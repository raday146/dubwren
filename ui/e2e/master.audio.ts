/** The live and exact previews of SPEC §4.7.3, rendered for real. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test, type Page } from "@playwright/test";

import presets from "../../contracts/master-presets.json" with { type: "json" };
import type { MasterChain, MasterSettings } from "../../contracts/src/project";
import { callEngine, document, readPcm24, track, writeWav } from "./engine";
import { residualDb, samples, type SignalSpec } from "./fixture";
import type { SectionScene } from "./masterRender";

const RATE = 44_100;
type Sound = keyof typeof presets.presets;
const sound = (id: Sound): MasterSettings =>
  presets.presets[id][0]?.settings as MasterSettings;

/** Nothing on: the song as it is. */
const PLAIN: MasterSettings = {
  ...sound("safe"),
  saturation: { ...sound("safe").saturation, enabled: false },
  stereo: { ...sound("safe").stereo, enabled: false },
};
const CONSOLE: MasterSettings = {
  ...PLAIN,
  stereo: {
    enabled: true,
    asymDb: 0.3,
    asymDelaySamples: 2,
    widthPct: 110,
    consoleTolerance: { enabled: true, amountPct: 100, seed: 7 },
  },
};

test.beforeEach(async ({ page }) => {
  await page.goto("/e2e/blank.html");
});

const colour = (
  page: Page,
  input: number[][],
  settings: MasterSettings,
  joins?: { sec: number; frame: number },
): Promise<[number[], number[]]> =>
  page.evaluate(
    async ({ input, settings, joins }) => {
      const module = "/e2e/masterRender.ts";
      const { renderColour } = (await import(
        module
      )) as typeof import("./masterRender");
      return renderColour(input, settings, joins);
    },
    { input, settings, joins },
  );

const section = (
  page: Page,
  scene: SectionScene,
): Promise<{ out: [number[], number[]]; latencySec: number }> =>
  page.evaluate(async (scene) => {
    const module = "/e2e/masterRender.ts";
    const { renderSection } = (await import(
      module
    )) as typeof import("./masterRender");
    return renderSection(scene);
  }, scene);

/**
 * What the engine's `render.master` makes of a signal, with "As it is": untouched, which is what
 * the colour gets here (the strip's own filters are in it), and with `settings`.
 */
function engine(
  spec: SignalSpec,
  seconds: number,
  settings: MasterSettings,
): [number[][], number[][]] {
  const dir = mkdtempSync(join(tmpdir(), "dubwren-master-"));
  try {
    const signal = samples(spec, seconds * RATE);
    // Two channels that differ, so that a swapped one shows.
    writeWav(join(dir, "stems/a.wav"), [signal, signal.map((x) => x * 0.6)]);
    const master = (of: MasterSettings): MasterChain => ({
      ...of,
      presetId: "safe",
      presetVersion: "1.0.0",
      loudnessTarget: null,
    });
    const files = [PLAIN, settings].map((of, i) => ({
      of,
      out: join(dir, `${i}.wav`),
    }));
    callEngine(
      files.map(({ of, out }) => ({
        method: "render.master",
        params: {
          doc: {
            ...document([track("a")], seconds),
            master: master(of),
          },
          projectDir: dir,
          out,
          sampleRate: RATE,
        },
      })),
    );
    return files.map(({ out }) => readPcm24(out)) as [number[][], number[][]];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const NOISE: SignalSpec = { amp: 0.25 };

test("the browser's nodes are as late as the graph counts on", async ({
  page,
}) => {
  const late = await page.evaluate(async () => {
    const [render, colour, section] = await Promise.all(
      [
        "/e2e/masterRender.ts",
        "/src/master/colour.ts",
        "/src/master/section.ts",
      ].map((module) => import(module) as Promise<unknown>),
    );
    const { nodeLatencies } = render as typeof import("./masterRender");
    return {
      found: await nodeLatencies(),
      counted: {
        shaper: (colour as typeof import("../src/master/colour"))
          .SHAPER_LATENCY,
        limiter: (section as typeof import("../src/master/section"))
          .LIMITER_LATENCY,
      },
    };
  });
  expect(late.found).toEqual(late.counted);
});

test("the stereo character with console tolerance is the engine's", async ({
  page,
}) => {
  const [plain, wanted] = engine(NOISE, 2, CONSOLE);
  const out = await colour(page, plain, CONSOLE);
  for (const ch of [0, 1] as const) {
    const db = residualDb(out[ch], wanted[ch] ?? []);
    console.log(`console tolerance, channel ${ch}: ${db.toFixed(1)} dBFS`);
    expect(db).toBeLessThan(-60);
  }
});

test("the live preview's wow and flutter is the engine's", async ({ page }) => {
  const settings = {
    ...PLAIN,
    wowFlutter: { ...sound("vintage").wowFlutter, enabled: true },
  };
  // Treble, where a modulated `DelayNode` was rough.
  const [plain, wanted] = engine({ hz: 5000, amp: 0.5 }, 2, settings);
  // The preview's kernel hears the shaper's 192 samples of silence before the song does. Given the
  // song from 192 samples in, it is where the engine's swing is.
  const out = await colour(
    page,
    plain.map((c) => c.slice(192)),
    settings,
  );
  const db = residualDb(
    out[0].slice(RATE / 2, RATE),
    (wanted[0] ?? []).slice(RATE / 2 + 192, RATE + 192),
  );
  console.log(`wow and flutter: ${db.toFixed(1)} dBFS`);
  expect(db).toBeLessThan(-90);
});

for (const id of ["safe", "warm", "vintage"] as const) {
  test(`saturation is near the engine's (${id})`, async ({ page }) => {
    const settings = {
      ...PLAIN,
      saturation: { ...sound(id).saturation, autoGain: false },
    };
    // In time, and the same curve: only the filters around the oversampled part differ, high up.
    const spec = { hz: 997, amp: 0.7 };
    const [plain, wanted] = engine(spec, 2, settings);
    const out = await colour(page, plain, settings);
    const db = residualDb(out[0].slice(RATE), (wanted[0] ?? []).slice(RATE));
    console.log(`saturation ${id}: ${db.toFixed(1)} dBFS`);
    expect(db).toBeLessThan(-90);
  });
}

// Treble and the newest Vintage: its wobble and movement, and the sound as first released, whose
// wobble wanders.
for (const version of [0, 1]) {
  test(`wherever the preview joins the song, it moves as the engine does (vintage ${version})`, async ({
    page,
  }) => {
    const all = presets.presets.vintage[version]?.settings as MasterSettings;
    const settings = {
      ...all,
      // The level that auto gain matches is the engine's alone.
      saturation: { ...all.saturation, autoGain: false },
    };
    const [plain, wanted] = engine({ hz: 1000, amp: 0.3 }, 8, settings);
    const from = 3 * RATE;
    const out = await colour(
      page,
      plain.map((c) => c.slice(from)),
      settings,
      { sec: 0.5, frame: from },
    );
    const db = residualDb(
      out[0].slice(RATE, 4 * RATE),
      (wanted[0] ?? []).slice(from + RATE, from + 4 * RATE),
    );
    console.log(`joined at 3 s, vintage ${version}: ${db.toFixed(1)} dBFS`);
    expect(db).toBeLessThan(-70);
  });
}

test("with everything off the three are one sound at one time", async ({
  page,
}) => {
  const scene = {
    seconds: 1,
    mix: NOISE,
    exact: NOISE,
    settings: PLAIN,
    mixLatency: 72,
  };
  const [mix, live, exact] = await Promise.all(
    (["mix", "live", "exact"] as const).map((first) =>
      section(page, { ...scene, first }),
    ),
  );
  if (!mix || !live || !exact) throw new Error("no render");
  // Past the limiter's opening, which is before a transport's first sound.
  const from = RATE / 4;
  const rest = (r: typeof mix): number[] => r.out[0].slice(from);
  expect(residualDb(rest(live), rest(mix))).toBeLessThan(-80);
  expect(residualDb(rest(exact), rest(mix))).toBeLessThan(-90);
  // And that is where the player says it is.
  const heard = mix.out[0].findIndex((x) => Math.abs(x) > 0.001);
  expect(Math.abs(heard - (72 + mix.latencySec * RATE))).toBeLessThan(5);
});

test("the live preview is there from the first sound on", async ({ page }) => {
  const { out } = await section(page, {
    seconds: 0.3,
    mix: { hz: 200, amp: 0.3 },
    settings: PLAIN,
    first: "live",
  });
  const top = (from: number): number =>
    Math.max(...out[0].slice(from, from + 441).map(Math.abs));
  // A transport starts 50 ms after its context.
  expect(
    20 * Math.log10(top(0.0632 * RATE) / top(0.28 * RATE)),
  ).toBeGreaterThan(-0.5);
});

/** The largest step that the sound itself does not have: of the second difference, in dBFS. */
function worstStepDb(out: number[]): number {
  let worst = 0;
  for (let i = 2; i < out.length; i++) {
    const bend = (out[i] ?? 0) - 2 * (out[i - 1] ?? 0) + (out[i - 2] ?? 0);
    worst = Math.max(worst, Math.abs(bend));
  }
  return 20 * Math.log10(worst);
}

// Low, so that its own second difference is far under −60 dBFS.
// A ramp's corner bends by as much as the two sides differ right there, which can be all of −60 dBFS.
// The phase makes up for the 48 samples by which the section grew, so the corners stay where they
// were on the wave.
const GROWN = (60 * 48) / RATE; // in cycles
const LOW: SignalSpec = { hz: 60, amp: 0.5 };
const SWITCHED: SignalSpec = { ...LOW, phase: GROWN };
const LATER: SignalSpec = { hz: 60, amp: 0.4, phase: 0.1 + GROWN };

for (const lateBlocks of [0, 6]) {
  test(`no switch steps, with the audio thread ${lateBlocks} blocks late`, async ({
    page,
  }) => {
    const order = ["mix", "live", "exact", "mix", "exact", "live", "mix"];
    const { out } = await section(page, {
      seconds: 3,
      mix: SWITCHED,
      exact: LATER,
      settings: sound("warm"),
      gainDb: 3,
      first: "mix",
      lateBlocks,
      steps: order.map((heard, i) => ({
        at: 0.4 + i * 0.3,
        show: { heard: heard as "mix", gainDb: -i },
      })),
    });
    for (const channel of out) {
      const db = worstStepDb(channel.slice(RATE * 0.35));
      console.log(
        `switching, ${lateBlocks} blocks late: ${db.toFixed(1)} dBFS`,
      );
      expect(db).toBeLessThan(-60);
    }
  });

  test(`a new setting does not step, with the audio thread ${lateBlocks} blocks late`, async ({
    page,
  }) => {
    const { out } = await section(page, {
      seconds: 3,
      mix: LOW,
      settings: sound("safe"),
      first: "live",
      lateBlocks,
      steps: [
        { at: 0.5, settings: sound("vintage"), gainDb: 4 },
        { at: 1, settings: CONSOLE, gainDb: 0 },
        { at: 1.5, settings: sound("warm"), gainDb: 2 },
        { at: 2, settings: PLAIN },
      ],
    });
    const db = worstStepDb(out[0].slice(RATE * 0.35));
    console.log(
      `new settings, ${lateBlocks} blocks late: ${db.toFixed(1)} dBFS`,
    );
    expect(db).toBeLessThan(-60);
  });
}
