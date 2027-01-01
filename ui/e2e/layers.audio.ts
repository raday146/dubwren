/// <reference types="node" />
/**
 * Aux layers, preview against render (SPEC §4.6, §4.4.4): the engine's `render.mix` and the
 * mixer's graph in an `OfflineAudioContext` make the same mix, and the seam gates hold in both.
 * The engine runs for real (`uv`, from `engine/`).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test, type Page } from "@playwright/test";

import type { Track } from "../../contracts/src/project";
import {
  callEngine,
  document,
  readWav,
  track,
  writeWav,
  type Call,
} from "./engine";
import { channelsOf, RATE, residualDb, type SignalSpec } from "./fixture";
import type { LayerScene, SeamCase, Source } from "./layerRender";

test.beforeEach(async ({ page }) => {
  await page.goto("/e2e/blank.html");
});

async function inPage<T, A>(
  page: Page,
  name: "renderScene" | "seamGates" | "loudestPerPeriod",
  arg: A,
): Promise<T> {
  return page.evaluate(
    async ({ name, arg }) => {
      const module = "/e2e/layerRender.ts";
      const m = (await import(module)) as Record<
        string,
        (a: unknown) => Promise<unknown>
      >;
      return m[name]?.(arg);
    },
    { name, arg },
  ) as Promise<T>;
}

// --- Parity ---------------------------------------------------------------------------------

const SECONDS = 10;

interface Fixture {
  tracks: Track[];
  signals: Record<string, SignalSpec>;
}

/** Four stems and three layers: a loop from the middle of a file, one from its start, and a layer
 *  that runs past the end of the song. All settings differ, so each part of a strip is heard. */
function fixture(): Fixture {
  const stems: [string, SignalSpec, Partial<Track>][] = [
    ["drums", { amp: 0.5, seed: 3 }, { hpf: { enabled: true, freqHz: 80 } }],
    ["bass", { hz: 55, amp: 0.4, channels: 1 }, { faderDb: -3, pan: -0.3 }],
    ["vocals", { hz: 300, amp: 0.3 }, { lpf: { enabled: true, freqHz: 5000 } }],
    ["other", { amp: 0.2, seed: 9 }, { trimDb: 3, pan: 0.6 }],
  ];
  const layers: [string, SignalSpec, Partial<Track>][] = [
    [
      "kit",
      { amp: 0.5, seed: 21 },
      {
        offsetSec: 1.5,
        trimDb: -6,
        pan: 0.4,
        hpf: { enabled: true, freqHz: 100 },
        loop: { enabled: true, startSec: 0.25, endSec: 1.75 },
      },
    ],
    [
      "bed",
      { amp: 0.4, seed: 5 },
      {
        trimDb: -9,
        lpf: { enabled: true, freqHz: 3000 },
        loop: { enabled: true },
      },
    ],
    [
      "rain",
      { hz: 220, amp: 0.5, channels: 1 },
      { offsetSec: 8, trimDb: -6, faderDb: -2 },
    ],
  ];
  const signals: Record<string, SignalSpec> = {};
  const tracks = [
    ...stems.map(([id, signal, patch]) => {
      signals[id] = signal;
      return track(id, patch);
    }),
    ...layers.map(([id, signal, patch]) => {
      signals[id] = signal;
      return track(id, {
        kind: "aux",
        file: `layers/${id}.wav`,
        color: "stem.aux",
        ...patch,
      });
    }),
  ];
  return { tracks, signals };
}

/** File lengths in seconds: the stems are the song, the layers are shorter than it. */
const LENGTH: Record<string, number> = { kit: 2, bed: 1.2, rain: 4 };

function writeProject(dir: string, { tracks, signals }: Fixture): void {
  for (const t of tracks) {
    const frames = Math.round((LENGTH[t.id] ?? SECONDS) * RATE);
    writeWav(
      join(dir, t.file),
      channelsOf(signals[t.id] as SignalSpec, frames),
    );
  }
}

async function scene(
  fx: Fixture,
  dir: string,
  tracks: Track[],
): Promise<LayerScene> {
  const loops = tracks.filter((t) => t.kind === "aux" && t.loop.enabled);
  const built = callEngine(
    loops.map((t): Call => ({
      method: "layer.buildLoop",
      params: {
        doc: document(tracks, SECONDS),
        trackId: t.id,
        projectDir: dir,
        outDir: join(dir, "cache/loops"),
      },
    })),
  );
  const sources: Record<string, Source> = {};
  for (const t of tracks) {
    const at = loops.indexOf(t);
    const loopFile = built[at]?.loopFile as string | undefined;
    sources[t.id] =
      at >= 0 && loopFile
        ? { samples: readWav(loopFile), loop: true }
        : {
            signal: fx.signals[t.id] as SignalSpec,
            frames: Math.round((LENGTH[t.id] ?? SECONDS) * RATE),
          };
  }
  return {
    seconds: SECONDS,
    tracks: tracks.map((t) => ({
      id: t.id,
      kind: t.kind,
      trimDb: t.trimDb,
      faderDb: t.faderDb,
      pan: t.pan,
      hpf: t.hpf,
      lpf: t.lpf,
      mute: t.mute,
      solo: t.solo,
      offsetSec: t.offsetSec,
    })),
    sources,
  };
}

function engineMix(dir: string, tracks: Track[]): number[][] {
  const out = join(dir, "renders/previews/mix.wav");
  callEngine([
    {
      method: "render.mix",
      params: { doc: document(tracks, SECONDS), projectDir: dir, out },
    },
  ]);
  return readWav(out);
}

const both = (c: number[][]): number[] => c.flat();

test("the engine's mix of a 10 s project with stems and layers is the preview's, within −60 dBFS", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const fx = fixture();
  const dir = mkdtempSync(join(tmpdir(), "dubwren-parity-"));
  writeProject(dir, fx);

  const rendered = engineMix(dir, fx.tracks);
  const preview = await inPage<number[][], LayerScene>(
    page,
    "renderScene",
    await scene(fx, dir, fx.tracks),
  );

  expect(rendered[0]).toHaveLength(SECONDS * RATE);
  expect(residualDb(both(rendered), both(preview))).toBeLessThanOrEqual(-60);

  // The test hears a layer: moved 5 ms, it no longer passes.
  const moved = fx.tracks.map((t) =>
    t.id === "rain" ? { ...t, offsetSec: t.offsetSec + 0.005 } : t,
  );
  const shifted = await inPage<number[][], LayerScene>(
    page,
    "renderScene",
    await scene(fx, dir, moved),
  );
  expect(residualDb(both(rendered), both(shifted))).toBeGreaterThan(-60);
});

test("mute, solo and a layer past the end of the song are the same in both", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const fx = fixture();
  const dir = mkdtempSync(join(tmpdir(), "dubwren-parity-"));
  writeProject(dir, fx);
  const tracks = fx.tracks.map((t) =>
    t.id === "bass"
      ? { ...t, mute: true }
      : t.id === "kit"
        ? { ...t, solo: true }
        : t,
  );

  const rendered = engineMix(dir, tracks);
  const preview = await inPage<number[][], LayerScene>(
    page,
    "renderScene",
    await scene(fx, dir, tracks),
  );

  expect(residualDb(both(rendered), both(preview))).toBeLessThanOrEqual(-60);
});

test("a looping layer plays on until the end of the song, in preview and in the render", async ({
  page,
}) => {
  test.setTimeout(240_000);
  // 1.2 s of noise at 1.5 s in a song that is silent otherwise.
  const silent = track("drums", { mute: true });
  const bed = track("bed", {
    kind: "aux",
    file: "layers/bed.wav",
    offsetSec: 1.5,
    loop: { enabled: true },
  });
  const once = { ...bed, loop: { enabled: false } };
  const fx: Fixture = {
    tracks: [silent, bed],
    signals: { drums: { amp: 0.5, seed: 3 }, bed: { amp: 0.4, seed: 5 } },
  };
  const dir = mkdtempSync(join(tmpdir(), "dubwren-loop-end-"));
  writeProject(dir, fx);

  /** The quarter seconds of the song in which something is heard. */
  const heard = ([left = []]: number[][]): number[] =>
    Array.from({ length: SECONDS * 4 }, (_, i) => i).filter((i) =>
      left
        .slice((i * RATE) / 4, ((i + 1) * RATE) / 4)
        .some((x) => Math.abs(x) > 0.01),
    );
  const preview = async (tracks: Track[]): Promise<number[][]> =>
    inPage<number[][], LayerScene>(
      page,
      "renderScene",
      await scene(fx, dir, tracks),
    );

  const toTheEnd = Array.from({ length: SECONDS * 4 - 6 }, (_, i) => i + 6);
  expect(heard(await preview([silent, bed]))).toEqual(toTheEnd);
  expect(heard(engineMix(dir, [silent, bed]))).toEqual(toTheEnd);
  // Without Loop it ends with its file: the test hears the repeats.
  expect(heard(await preview([silent, once]))).toEqual([6, 7, 8, 9, 10]);
});

// --- Seam gates in preview ------------------------------------------------------------------

const N = { crossfade: 662, fade: 220 } as const;
/** Region start in the file: enough samples before it for a crossfade, or too few. */
const START = { crossfade: 1000, fade: 0 } as const;
type Mode = keyof typeof N;

interface Fixed {
  file: Float32Array[];
  start: number;
  period: number;
  mode: Mode;
}

/** A sine file and the period of a region that starts at phase (k + 0.5) x 30 degrees and ends on
 *  the far peak (the engine tests' fixture). */
function sine(freq: number, k: number, mode: Mode): Fixed {
  const start = START[mode];
  const phase = (k + 0.5) / 12;
  const far = Math.sin(2 * Math.PI * phase) > 0 ? 0.75 : 0.25;
  const cycles = ((((far - phase) % 1) + 1) % 1) + Math.floor(freq / 4);
  const period = Math.round((cycles * RATE) / freq) + 1;
  const x = new Float32Array(start + period + 100).map(
    (_, n) =>
      0.5 * Math.sin(2 * Math.PI * (phase + (freq * (n - start)) / RATE)),
  );
  return { file: [x, x], start, period, mode };
}

function noise(seed: number, mode: Mode): Fixed {
  const x = new Float32Array(20_000);
  let s = seed + 1;
  x.forEach((_, i) => {
    s = (s * 48_271) % 2_147_483_647;
    x[i] = 0.5 * ((s / 2_147_483_647) * 2 - 1);
  });
  return { file: [x, x], start: START[mode], period: 11_025, mode };
}

/** Builds each fixture's treated loop with the engine, and measures its seams in the page. */
async function gates(
  page: Page,
  fixed: Fixed[],
): Promise<{ treated: number; untreated: number }[]> {
  const dir = mkdtempSync(join(tmpdir(), "dubwren-seams-"));
  const tracks = fixed.map((f, i) => {
    writeWav(join(dir, `layers/s${String(i)}.wav`), f.file);
    return track(`s${String(i)}`, {
      kind: "aux",
      file: `layers/s${String(i)}.wav`,
      loop: {
        enabled: true,
        startSec: f.start / RATE,
        endSec: (f.start + f.period) / RATE,
      },
    });
  });
  const built = callEngine(
    tracks.map((t) => ({
      method: "layer.buildLoop",
      params: {
        doc: document([t], 1),
        trackId: t.id,
        projectDir: dir,
        outDir: join(dir, "cache/loops"),
      },
    })),
  );
  const cases: SeamCase[] = fixed.map((f, i) => ({
    treated: readWav(built[i]?.loopFile as string),
    raw: f.file.map((c) => Array.from(c.slice(f.start, f.start + f.period))),
    period: f.period,
    n: N[f.mode],
  }));
  return inPage(page, "seamGates", cases);
}

test("a sine's seams stand out by no more than 12 dB in preview, and untreated ones by 35 dB or more", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const fixed = (["crossfade", "fade"] as const).flatMap((mode) =>
    [50, 100, 220, 440].flatMap((freq) =>
      Array.from({ length: 12 }, (_, k) => sine(freq, k, mode)),
    ),
  );
  const results = await gates(page, fixed);
  results.forEach(({ treated, untreated }, i) => {
    const f = fixed[i] as Fixed;
    expect(treated, `case ${String(i)} (${f.mode})`).toBeLessThanOrEqual(12);
    expect(
      untreated,
      `case ${String(i)} (${f.mode}, untreated)`,
    ).toBeGreaterThanOrEqual(35);
  });
});

test("a white-noise seam stands out by no more than 6 dB in preview", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const fixed = (["crossfade", "fade"] as const).flatMap((mode) =>
    [0, 1, 2, 3, 4].map((seed) => noise(seed, mode)),
  );
  const results = await gates(page, fixed);
  results.forEach(({ treated }) => {
    expect(treated).toBeLessThanOrEqual(6);
  });
});

test("after 64 repeats a looping layer is still on the grid in preview", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const period = 1471;
  const tick = 700;
  const x = new Float32Array(period);
  x[tick] = 0.5;
  const dir = mkdtempSync(join(tmpdir(), "dubwren-grid-"));
  writeWav(join(dir, "layers/t.wav"), [x, x]);
  const t = track("t", {
    kind: "aux",
    file: "layers/t.wav",
    loop: { enabled: true, startSec: 0, endSec: period / RATE },
  });
  const [built] = callEngine([
    {
      method: "layer.buildLoop",
      params: {
        doc: document([t], 1),
        trackId: "t",
        projectDir: dir,
        outDir: join(dir, "cache/loops"),
      },
    },
  ]);

  const at = await inPage<number[], unknown>(page, "loudestPerPeriod", {
    samples: readWav(built?.loopFile as string),
    repeats: 65,
  });
  expect(at).toEqual(Array<number>(65).fill(tick));
});
