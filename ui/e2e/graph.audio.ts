/** The mix graph of SPEC §4.4.2, rendered for real. */
import { expect, test, type Page } from "@playwright/test";

import type { StripSettings } from "../src/mix/graph";
import type { Scene } from "./render";

function strip(id: string, patch: Partial<StripSettings> = {}): StripSettings {
  return {
    id,
    kind: "stem",
    trimDb: 0,
    faderDb: 0,
    pan: 0,
    hpf: { enabled: false, freqHz: 20 },
    lpf: { enabled: false, freqHz: 20_000 },
    mute: false,
    solo: false,
    ...patch,
  };
}

async function render(page: Page, scene: Scene): Promise<[number[], number[]]> {
  return page.evaluate(async (scene) => {
    const module = "/e2e/render.ts";
    const { render } = (await import(module)) as typeof import("./render");
    return render(scene);
  }, scene);
}

/** RMS in dB of the second half, after filters and ramps have settled. */
function level(samples: number[]): number {
  const tail = samples.slice(samples.length / 2);
  const power = tail.reduce((sum, s) => sum + s * s, 0) / tail.length;
  return 10 * Math.log10(power);
}

/** The largest jump between neighbouring samples: what a click is. */
function largestStep(samples: number[]): number {
  return samples.reduce(
    (worst, s, i) => Math.max(worst, Math.abs(s - (samples[i - 1] ?? s))),
    0,
  );
}

const SINE = { hz: 440, amp: 0.25 };
/** RMS of `SINE` in dB. */
const SINE_DB = 20 * Math.log10(0.25 / Math.SQRT2);

test.beforeEach(async ({ page }) => {
  await page.goto("/e2e/blank.html");
});

async function levels(
  page: Page,
  patch: Partial<StripSettings>,
  hz = SINE.hz,
): Promise<[number, number]> {
  const [left, right] = await render(page, {
    seconds: 0.4,
    tracks: [strip("a", patch)],
    signals: { a: { ...SINE, hz } },
  });
  return [level(left), level(right)];
}

test("a flat strip passes the signal at its level", async ({ page }) => {
  const [left, right] = await levels(page, {});
  expect(left).toBeCloseTo(SINE_DB, 1);
  expect(right).toBeCloseTo(SINE_DB, 1);
});

test("trim and fader are gains in dB", async ({ page }) => {
  expect((await levels(page, { trimDb: 6 }))[0]).toBeCloseTo(SINE_DB + 6, 1);
  expect((await levels(page, { faderDb: -12 }))[0]).toBeCloseTo(
    SINE_DB - 12,
    1,
  );
  expect((await levels(page, { faderDb: null }))[0]).toBe(-Infinity);
});

test("pan moves the sound to one side", async ({ page }) => {
  const [left, right] = await levels(page, { pan: -1 });
  expect(right).toBeLessThan(-100);
  expect(left).toBeCloseTo(SINE_DB + 6, 1);
});

test("the high-pass cuts below its frequency", async ({ page }) => {
  const [left] = await levels(
    page,
    { hpf: { enabled: true, freqHz: 2000 } },
    100,
  );
  // 12 dB/oct, 4.3 octaves down.
  expect(left).toBeLessThan(SINE_DB - 45);
});

test("the high-pass is 3 dB down at its frequency (Butterworth)", async ({
  page,
}) => {
  const [left] = await levels(
    page,
    { hpf: { enabled: true, freqHz: 440 } },
    440,
  );
  expect(left).toBeCloseTo(SINE_DB - 3, 1);
});

test("the low-pass cuts above its frequency", async ({ page }) => {
  const [left] = await levels(
    page,
    { lpf: { enabled: true, freqHz: 200 } },
    5000,
  );
  expect(left).toBeLessThan(SINE_DB - 45);
});

test("mute and another track's solo silence a strip", async ({ page }) => {
  expect((await levels(page, { mute: true }))[0]).toBe(-Infinity);
  const [left] = await render(page, {
    seconds: 0.2,
    tracks: [strip("a"), strip("b", { solo: true })],
    signals: { a: SINE },
  });
  expect(level(left)).toBe(-Infinity);
});

test("stems and aux layers sum on the master", async ({ page }) => {
  const [left] = await render(page, {
    seconds: 0.2,
    tracks: [strip("a"), strip("b", { kind: "aux" })],
    signals: { a: SINE, b: SINE },
  });
  expect(level(left)).toBeCloseTo(SINE_DB + 6, 1);
});

for (const [what, after] of [
  ["muting", [strip("a", { mute: true })]],
  ["soloing another track", [strip("a"), strip("b", { solo: true })]],
] as const) {
  test(`${what} while playing does not click`, async ({ page }) => {
    const [left] = await render(page, {
      seconds: 0.4,
      tracks: after.map((t) => strip(t.id)),
      signals: { a: { hz: 100, amp: 0.5 } },
      change: { at: 0.1025, tracks: [...after] },
    });
    // No larger than the sine's own steps plus the 10 ms ramp's.
    const own = 0.5 * 2 * Math.PI * (100 / 44_100);
    expect(largestStep(left)).toBeLessThan(own * 1.5);
    expect(level(left)).toBeLessThan(-100);
  });
}

test("a Raw/Prep switch carries on at the same position, without gap or click", async ({
  page,
}) => {
  // Noise never repeats: a voice one sample off would not cancel.
  const scene: Scene = {
    seconds: 0.4,
    tracks: [strip("a")],
    signals: { a: { amp: 0.5 } },
  };
  const [plain] = await render(page, scene);
  const [swapped] = await render(page, {
    ...scene,
    swap: { at: 0.1, id: "a" },
  });
  const worst = plain.reduce(
    (most, s, i) => Math.max(most, Math.abs(s - (swapped[i] ?? 0))),
    0,
  );
  // Below −90 dBFS on every sample, over the whole file.
  expect(worst).toBeLessThan(3e-5);
});

// The buffer cache writes a dropped buffer again for the next file (§4.4.1): a new source must
// then play what is in it now, not what an earlier source played from it.
test("a buffer written again after it has played sounds its new content", async ({
  page,
}) => {
  const heard = await page.evaluate(async () => {
    const buffer = new AudioBuffer({ length: 128, sampleRate: 44_100 });
    const played: number[] = [];
    for (const value of [0.25, 0.5]) {
      buffer.getChannelData(0).fill(value);
      const ctx = new OfflineAudioContext(1, 128, 44_100);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      source.start();
      played.push((await ctx.startRendering()).getChannelData(0)[64] ?? 0);
    }
    return played;
  });
  expect(heard).toEqual([0.25, 0.5]);
});
