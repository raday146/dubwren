/** The monitor section of SPEC §4.7.6, rendered for real. */
import { expect, test, type Page } from "@playwright/test";

import type { MonitorSetting } from "../src/mix/monitor";
import type { MonitorScene } from "./monitorRender";
import type { Scene } from "./render";

const RATE = 44_100;
const STEREO: MonitorSetting = {
  mode: "stereo",
  smallHz: 4000,
  sideBoost: false,
};
const using = (patch: Partial<MonitorSetting>): MonitorSetting => ({
  ...STEREO,
  ...patch,
});

async function render(
  page: Page,
  scene: MonitorScene,
): Promise<[number[], number[]]> {
  return page.evaluate(async (scene) => {
    const module = "/e2e/monitorRender.ts";
    const { renderMonitor } = (await import(
      module
    )) as typeof import("./monitorRender");
    return renderMonitor(scene);
  }, scene);
}

/** The input as the page makes it: float32, so that nothing is rounded twice. */
async function input(
  page: Page,
  signal: { hz?: number; amp: number },
  frames: number,
): Promise<number[]> {
  return page.evaluate(
    async ({ signal, frames }) => {
      const module = "/e2e/render.ts";
      const { samples } = (await import(module)) as typeof import("./render");
      return Array.from(samples(signal, frames));
    },
    { signal, frames },
  );
}

const NOISE = { amp: 0.5 };
const SECONDS = 0.4;
const FRAMES = Math.round(SECONDS * RATE);

const peak = (samples: number[]): number =>
  samples.reduce((most, s) => Math.max(most, Math.abs(s)), 0);

test.beforeEach(async ({ page }) => {
  await page.goto("/e2e/blank.html");
});

test("Stereo passes both channels bit for bit", async ({ page }) => {
  const right = { hz: 330, amp: 0.3 };
  const [l, r] = await render(page, {
    seconds: SECONDS,
    left: NOISE,
    right,
    initial: STEREO,
  });
  expect(l).toEqual(await input(page, NOISE, FRAMES));
  expect(r).toEqual(await input(page, right, FRAMES));
});

test("Mono of a signal with L = R equals the input", async ({ page }) => {
  const [l, r] = await render(page, {
    seconds: SECONDS,
    left: NOISE,
    right: NOISE,
    initial: using({ mode: "mono" }),
  });
  const wanted = await input(page, NOISE, FRAMES);
  expect(l).toEqual(wanted);
  expect(r).toEqual(wanted);
});

test("Mono of L = −R is silence: the phase cancellation it checks for", async ({
  page,
}) => {
  const [l] = await render(page, {
    seconds: SECONDS,
    left: { hz: 440, amp: 0.5 },
    right: { hz: 440, amp: -0.5 },
    initial: using({ mode: "mono" }),
  });
  expect(peak(l)).toBeLessThan(1e-6);
});

test("Side-Only of a signal with L = R is at most −120 dBFS", async ({
  page,
}) => {
  const [l, r] = await render(page, {
    seconds: SECONDS,
    left: NOISE,
    right: NOISE,
    initial: using({ mode: "side" }),
  });
  const floor = 10 ** (-120 / 20);
  expect(peak(l)).toBeLessThanOrEqual(floor);
  expect(peak(r)).toBeLessThanOrEqual(floor);
});

test("Side-Only plays S = (L − R) / 2 to both sides, 6 dB louder on request", async ({
  page,
}) => {
  const wanted = (await input(page, NOISE, FRAMES)).map((s) => s / 2);
  const scene = {
    seconds: SECONDS,
    left: NOISE,
    right: { amp: 0 },
  };
  const [l, r] = await render(page, {
    ...scene,
    initial: using({ mode: "side" }),
  });
  expect(l).toEqual(wanted);
  expect(r).toEqual(wanted);
  const [boosted] = await render(page, {
    ...scene,
    initial: using({ mode: "side", sideBoost: true }),
  });
  const gain = boosted.reduce((s, x, i) => s + x * (wanted[i] ?? 0), 0);
  const power = wanted.reduce((s, x) => s + x * x, 0);
  expect(20 * Math.log10(gain / power)).toBeCloseTo(6, 2);
});

/** |H| in dB of an RBJ cookbook biquad (what Web Audio's filters are, §4.6) at `hz`. */
function rbj(type: "lowpass" | "highpass", f0: number, q: number, hz: number) {
  const w0 = (2 * Math.PI * f0) / RATE;
  const alpha = Math.sin(w0) / (2 * q);
  const c = Math.cos(w0);
  const [b0, b1] =
    type === "lowpass" ? [(1 - c) / 2, 1 - c] : [(1 + c) / 2, -(1 + c)];
  const [a0, a1, a2] = [1 + alpha, -2 * c, 1 - alpha];
  const w = (2 * Math.PI * hz) / RATE;
  const at = (x0: number, x1: number, x2: number): number =>
    Math.hypot(
      x0 + x1 * Math.cos(w) + x2 * Math.cos(2 * w),
      x1 * Math.sin(w) + x2 * Math.sin(2 * w),
    );
  return 20 * Math.log10(at(b0, b1, b0) / at(a0, a1, a2));
}

/** Butterworth, 24 dB/oct: two sections whose Qs are 1/(2 cos 22.5°) and 1/(2 cos 67.5°). */
const HP_QS = [0.5411961, 1.306563];
/** What the spec asks for: high-pass 100 Hz at 24 dB/oct, low-pass at `lp` Hz at 12 dB/oct. */
function smallSpeaker(lp: 4000 | 8000, hz: number): number {
  return (
    HP_QS.reduce((sum, q) => sum + rbj("highpass", 100, q, hz), 0) +
    rbj("lowpass", lp, Math.SQRT1_2, hz)
  );
}

for (const lp of [4000, 8000] as const) {
  test(`Small Speaker (${String(lp / 1000)} kHz) follows the specified filters within ±0.5 dB`, async ({
    page,
  }) => {
    for (const hz of [50, 100, 1000, 4000, 8000]) {
      const sine = { hz, amp: 0.5 };
      const [l] = await render(page, {
        seconds: 0.5,
        left: sine,
        right: sine,
        initial: using({ mode: "small", smallHz: lp }),
      });
      const tail = l.slice(l.length / 2);
      const rms = Math.sqrt(tail.reduce((s, x) => s + x * x, 0) / tail.length);
      const gainDb = 20 * Math.log10(rms / (0.5 / Math.SQRT2));
      expect(
        Math.abs(gainDb - smallSpeaker(lp, hz)),
        `${String(hz)} Hz`,
      ).toBeLessThan(0.5);
    }
  });
}

test("the reference is Butterworth: 3 dB down at each corner", () => {
  expect(
    smallSpeaker(4000, 100) - rbj("lowpass", 4000, Math.SQRT1_2, 100),
  ).toBeCloseTo(-3, 0);
  expect(
    smallSpeaker(4000, 4000) -
      rbj("highpass", 100, 0.5411961, 4000) -
      rbj("highpass", 100, 1.306563, 4000),
  ).toBeCloseTo(-3, 0);
});

/** The largest second difference: a smooth sine has almost none, a step has the step's size. */
function largestKink(samples: number[]): number {
  return samples.reduce(
    (worst, s, i) =>
      i < 2
        ? worst
        : Math.max(
            worst,
            Math.abs(s - 2 * (samples[i - 1] ?? 0) + (samples[i - 2] ?? 0)),
          ),
    0,
  );
}

/** After the filters have started up: their first milliseconds are not the switch. */
const settled = (samples: number[]): number[] => samples.slice(RATE / 20);

const MINUS_60 = 10 ** (-60 / 20);
for (const mode of ["mono", "small", "side"] as const) {
  test(`switching to ${mode} while playing does not click, and then back`, async ({
    page,
  }) => {
    const base: MonitorScene = {
      seconds: 0.5,
      left: { hz: 100, amp: 0.5 },
      right: { hz: 130, amp: 0.3 },
      initial: STEREO,
    };
    // A multiple of the 128-frame render quantum.
    const to = using({ mode });
    const [there] = await render(page, {
      ...base,
      changes: [{ at: (128 * 35) / RATE, to }],
    });
    const [back] = await render(page, {
      ...base,
      initial: to,
      changes: [{ at: (128 * 35) / RATE, to: STEREO }],
    });
    expect(largestKink(settled(there))).toBeLessThan(MINUS_60);
    expect(largestKink(settled(back))).toBeLessThan(MINUS_60);
    // It did switch: the end is not what the start was.
    expect(peak(there.slice(-2000))).not.toBeCloseTo(
      peak(back.slice(-2000)),
      3,
    );
  });
}

/** What a full switch of a 0.5 signal's level moves in one sample, over a 20 ms fade. */
const FADE_STEP = 0.5 / (0.02 * RATE);
/** The largest first difference: on a constant signal, the largest step of the gain. */
const largestStep = (samples: number[]): number =>
  samples.reduce(
    (worst, s, i) =>
      i < 1 ? worst : Math.max(worst, Math.abs(s - (samples[i - 1] ?? 0))),
    0,
  );

for (const lateBlocks of [1, 5]) {
  test(`a switch taken ${String(lateBlocks)} blocks late does not jump, also during an earlier fade`, async ({
    page,
  }) => {
    // A constant, L only: what comes out is the gain itself. 128-frame multiples.
    const at = (block: number): number => (128 * block) / RATE;
    const [l] = await render(page, {
      seconds: 0.5,
      left: { hz: 1e-6, amp: 0.5, phase: 0.25 },
      right: { amp: 0 },
      initial: STEREO,
      lateBlocks,
      changes: [
        { at: at(35), to: using({ mode: "mono" }) },
        { at: at(70), to: using({ mode: "side", sideBoost: true }) },
        // Inside the fade before it, which began 20 ms after its change.
        { at: at(72), to: STEREO },
        { at: at(74), to: using({ mode: "mono" }) },
        { at: at(120), to: STEREO },
      ],
    });
    // Two paths move at a time, the loudest of them by 1.
    expect(largestStep(settled(l))).toBeLessThanOrEqual(FADE_STEP * 1.05);
    expect(l.at(-1)).toBeCloseTo(0.5, 6);
  });
}

test("a change of Small Speaker's low-pass taken late does not click", async ({
  page,
}) => {
  const small = (smallHz: 4000 | 8000) => using({ mode: "small", smallHz });
  const sine = { hz: 1000, amp: 0.5 };
  const scene = { seconds: 0.5, left: sine, right: sine, lateBlocks: 5 };
  const [steady] = await render(page, { ...scene, initial: small(8000) });
  const [moved] = await render(page, {
    ...scene,
    initial: small(4000),
    changes: [{ at: (128 * 35) / RATE, to: small(8000) }],
  });
  // No sharper bend than the sine itself has.
  expect(largestKink(settled(moved))).toBeLessThan(
    largestKink(settled(steady)) * 1.02,
  );
  expect(moved.at(-1)).toBeCloseTo(steady.at(-1) ?? 0, 4);
});

test("a switch is done in 40 ms", async ({ page }) => {
  const sig = { hz: 440, amp: 0.5 };
  const at = (128 * 35) / RATE;
  const [l] = await render(page, {
    seconds: 0.5,
    left: sig,
    right: { amp: 0 },
    initial: STEREO,
    changes: [{ at, to: using({ mode: "mono" }) }],
  });
  const [stereo] = await render(page, {
    seconds: 0.5,
    left: sig,
    right: { amp: 0 },
    initial: STEREO,
  });
  const start = Math.round(at * RATE);
  // Before the switch: untouched. After the 20 ms lead, the 20 ms fade and a render quantum: half
  // the left channel.
  expect(l[start - 1]).toBe(stereo[start - 1]);
  const done = start + Math.round(0.04 * RATE) + 128;
  expect(l[done]).toBeCloseTo((stereo[done] ?? 0) / 2, 6);
});

test("an offline mix is bit for bit the same whatever the monitor mode", async ({
  page,
}) => {
  const strip = {
    kind: "stem",
    trimDb: 0,
    faderDb: 0,
    hpf: { enabled: false, freqHz: 20 },
    lpf: { enabled: false, freqHz: 20_000 },
    mute: false,
    solo: false,
  } as const;
  // Panned apart, so that Mono and Side-Only would change what is rendered if they reached it.
  const scene: Scene = {
    seconds: 0.5,
    tracks: [
      { ...strip, id: "drums", pan: -0.8 },
      { ...strip, id: "bass", pan: 0.6 },
    ],
    signals: { drums: { amp: 0.4 }, bass: { hz: 110, amp: 0.3 } },
  };
  const settings = [
    STEREO,
    using({ mode: "mono" }),
    using({ mode: "small", smallHz: 4000 }),
    using({ mode: "small", smallHz: 8000 }),
    using({ mode: "side" }),
    using({ mode: "side", sideBoost: true }),
  ];
  const renders = await page.evaluate(
    async ({ scene, settings }) => {
      const module = "/e2e/monitorRender.ts";
      const { renderMixUnderMonitor } = (await import(
        module
      )) as typeof import("./monitorRender");
      const out: [number[], number[]][] = [];
      for (const setting of settings) {
        out.push(await renderMixUnderMonitor(scene, setting));
      }
      return out;
    },
    { scene, settings },
  );
  const [first, ...rest] = renders;
  const [left = [], right = []] = first ?? [];
  // The mix is wide: not a signal that Mono or Side-Only would leave alone.
  const side = left.reduce(
    (sum, l, i) => sum + Math.abs(l - (right[i] ?? 0)),
    0,
  );
  expect(side).toBeGreaterThan(1);
  expect(rest).toHaveLength(settings.length - 1);
  for (const other of rest) expect(other).toEqual(first);
});
