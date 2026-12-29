/// <reference types="node" />
/**
 * The Drum Loop slot's audio gates (SPEC §4.8.14): `Guide | Loop` is click-free and
 * sample-aligned, and a loop placed at a lag plus a nudge is the same in preview and in the
 * engine's render, within −60 dBFS. The engine runs for real (`uv`, from `engine/`).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test, type Page } from "@playwright/test";

import type { DrumLoop, Track } from "../../contracts/src/project";
import { callEngine, document, readWav, track, writeWav } from "./engine";
import type { AbScene } from "./abRender";
import { channelsOf, RATE, residualDb } from "./fixture";
import type { LayerScene } from "./layerRender";

test.beforeEach(async ({ page }) => {
  await page.goto("/e2e/blank.html");
});

async function inPage<T>(
  page: Page,
  module: "/e2e/abRender.ts" | "/e2e/layerRender.ts",
  name: "renderAb" | "renderScene",
  arg: unknown,
): Promise<T> {
  return page.evaluate(
    async ({ module, name, arg }) => {
      const m = (await import(module)) as Record<
        string,
        (a: unknown) => Promise<unknown>
      >;
      return m[name]?.(arg);
    },
    { module, name, arg },
  ) as Promise<T>;
}

// --- A/B -------------------------------------------------------------------------------------

const HZ = 100;
const AMP = 0.5;
/** 1 s: 100 whole cycles, so the loop's own period is seamless. */
const PERIOD = RATE;
const flat = (id: string, mute: boolean, kind: Track["kind"]) => ({
  ...track(id, { kind, mute }),
});

function abScene(over: Partial<AbScene> = {}): AbScene {
  return {
    seconds: 6,
    guide: flat("guide", true, "stem"),
    loop: flat("loop", false, "aux"),
    offsetSec: 0.5,
    periodFrames: PERIOD,
    hz: HZ,
    amp: AMP,
    switches: [2, 3.5],
    ...over,
  };
}

/** The guide alone, never switched: what the mix must stay as through every switch. */
async function guideAlone(page: Page): Promise<number[]> {
  return inPage<number[]>(
    page,
    "/e2e/abRender.ts",
    "renderAb",
    abScene({
      guide: flat("guide", false, "stem"),
      loop: flat("loop", true, "aux"),
      switches: [],
    }),
  );
}

/** From where the loop has started to the end, away from the first samples' filter settling. */
const from = Math.round(0.6 * RATE);
const step = (y: ArrayLike<number>): number => {
  let biggest = 0;
  for (let i = 1; i < y.length; i++) {
    biggest = Math.max(biggest, Math.abs((y[i] ?? 0) - (y[i - 1] ?? 0)));
  }
  return biggest;
};

test("switching Guide | Loop during playback leaves the sound where it was: no click, no shift", async ({
  page,
}) => {
  const out = await inPage<number[]>(
    page,
    "/e2e/abRender.ts",
    "renderAb",
    abScene(),
  );
  const want = (await guideAlone(page)).slice(from);
  const got = out.slice(from);
  {
    const all = await guideAlone(page);
    const seg = (a: number, b: number) => {
      const x = out.slice(a * RATE, b * RATE),
        y = all.slice(a * RATE, b * RATE);
      let max = 0,
        at = 0;
      x.forEach((v, i) => {
        const d = Math.abs(v - (y[i] ?? 0));
        if (d > max) {
          max = d;
          at = i;
        }
      });
      return `${a}-${b}s rms ${residualDb(x, y).toFixed(3)} dB, max ${max.toExponential(3)} at ${(a + at / RATE).toFixed(4)}s`;
    };
    console.log(
      "DIAG total",
      residualDb(got, want).toFixed(5),
      process.platform,
      process.arch,
    );
    for (const [a, b] of [
      [0.6, 1],
      [1, 2],
      [2, 2.5],
      [2.5, 3.5],
      [3.5, 4],
      [4, 5],
      [5, 6],
    ] as const)
      console.log("DIAG", seg(a, b));
    for (const [name, x] of [
      ["got", out],
      ["want", all],
    ] as const) {
      const bytes = Buffer.from(
        Float32Array.from(x.slice(0.5 * RATE, 0.75 * RATE)).buffer,
      ).toString("base64");
      for (let i = 0; i < bytes.length; i += 8000)
        console.log(`DUMP ${name} ${bytes.slice(i, i + 8000)}`);
    }
  }
  // Both gates ramp with the same time constant, so their gains always add up to 1: the same
  // music, switched twice, is the same samples (§4.4.3).
  expect(residualDb(got, want)).toBeLessThanOrEqual(-90);
  // And no step: the biggest sample-to-sample move is the sine's own.
  expect(step(got)).toBeLessThanOrEqual(step(want) * 1.001);
});

test("the test hears a loop that is one sample late", async ({ page }) => {
  const out = await inPage<number[]>(
    page,
    "/e2e/abRender.ts",
    "renderAb",
    abScene({ skewFrames: -2 }),
  );
  const want = (await guideAlone(page)).slice(from);
  expect(residualDb(out.slice(from), want)).toBeGreaterThan(-60);
});

// --- Parity ----------------------------------------------------------------------------------

const SECONDS = 8;
/** The engine's lag for a loop (a multiple of its 1.45 ms frames is not needed) plus a nudge. */
const LAG_SEC = 0.2371;
const NUDGE_MS = 17;

function drumLoopTrack(over: Partial<Track> = {}): Track {
  const drumLoop: DrumLoop = {
    guideTrackId: "drums.guide",
    align: {
      lagSec: LAG_SEC,
      confidence: 0.9,
      method: "auto",
      alternatives: [LAG_SEC],
    },
    nudgeMs: NUDGE_MS,
    seam: { mode: "fade", samples: 220 },
  };
  return track("loop", {
    kind: "aux",
    name: "break",
    file: "layers/loop.wav",
    color: "stem.aux",
    trimDb: -6,
    offsetSec: Math.max(0, LAG_SEC + NUDGE_MS / 1000),
    loop: { enabled: true, startSec: 0, endSec: 1.5 },
    drumLoop,
    ...over,
  });
}

function project(): { dir: string; tracks: Track[] } {
  const dir = mkdtempSync(join(tmpdir(), "dubwren-loop-"));
  const tracks = [
    track("no_drums", { hpf: { enabled: true, freqHz: 60 } }),
    track("drums.guide", { mute: true }),
    drumLoopTrack(),
  ];
  const song = Math.round(SECONDS * RATE);
  writeWav(
    join(dir, "stems/no_drums.wav"),
    channelsOf({ amp: 0.3, seed: 4 }, song),
  );
  writeWav(
    join(dir, "stems/drums.guide.wav"),
    channelsOf({ amp: 0.5, seed: 7 }, song),
  );
  // A broadband loop: a sub-sample misplacement shows up in it.
  writeWav(
    join(dir, "layers/loop.wav"),
    channelsOf({ amp: 0.5, seed: 21 }, Math.round(1.5 * RATE)),
  );
  return { dir, tracks };
}

async function previewOf(
  page: Page,
  dir: string,
  tracks: Track[],
): Promise<number[][]> {
  const loop = tracks.find((t) => t.drumLoop) as Track;
  const [built] = callEngine([
    {
      method: "layer.buildLoop",
      params: {
        doc: document(tracks, SECONDS),
        trackId: loop.id,
        projectDir: dir,
        outDir: join(dir, "cache/loops"),
      },
    },
  ]);
  const scene: LayerScene = {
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
    sources: Object.fromEntries(
      tracks.map((t) => [
        t.id,
        t.id === loop.id
          ? { samples: readWav(built?.loopFile as string), loop: true }
          : {
              signal:
                t.id === "no_drums"
                  ? { amp: 0.3, seed: 4 }
                  : { amp: 0.5, seed: 7 },
              frames: Math.round(SECONDS * RATE),
            },
      ]),
    ),
  };
  return inPage(page, "/e2e/layerRender.ts", "renderScene", scene);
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

test("a loop at an engine lag plus a nudge is the same in preview and render, within −60 dBFS", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const { dir, tracks } = project();
  const rendered = engineMix(dir, tracks);
  const preview = await previewOf(page, dir, tracks);
  expect(residualDb(rendered.flat(), preview.flat())).toBeLessThanOrEqual(-60);

  // A nudge of 1 ms is heard: the same project, nudged, no longer passes.
  const nudged = tracks.map((t) =>
    t.drumLoop ? { ...t, offsetSec: t.offsetSec + 0.001 } : t,
  );
  const moved = await previewOf(page, dir, nudged);
  expect(residualDb(rendered.flat(), moved.flat())).toBeGreaterThan(-60);
});
