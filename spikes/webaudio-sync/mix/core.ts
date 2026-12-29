// Stands in for the app's core: a project of 6 stems and 2 layers over the files `run.sh` made.
// Every fader is at −∞, so the check is silent.
import {
  convertFileSrc as realSrc,
  invoke as real,
} from "../../../node_modules/@tauri-apps/api/core.js";

import { emit } from "./event";

/** A query, which tells two readings of one file apart, stays outside the encoded path. */
export function convertFileSrc(path: string): string {
  const [file = "", query] = path.split("?");
  return realSrc(file) + (query ? `?${query}` : "");
}

import type { ProjectDocument } from "../../../contracts/src/project";
import type { Check } from "../../../ui/src/master/checks";
import type { PrepTrack, TrackFile } from "../../../ui/src/prep/types";

export const IDS = [
  "drums",
  "bass",
  "vocals",
  "other",
  "guitar",
  "piano",
  "layer1",
  "layer2",
];

// The screen asks for the document and the tracks at once: both wait for the one listing.
let listing: Promise<string[]> | undefined;
let files: string[] = [];
/** What "Check the song" finds: every row that a song can have. */
const CHECKS: Check[] = [
  {
    id: "loudness",
    measured: "master",
    status: "pass",
    values: [
      { name: "lufsI", value: -14, unit: "LUFS" },
      { name: "truePeakDbtp", value: -1.05, unit: "dBTP" },
    ],
  },
  {
    id: "stereo-phase",
    measured: "master",
    status: "warning",
    values: [
      { name: "mean", value: 0.9, unit: "" },
      { name: "worst", value: -0.1, unit: "" },
    ],
    ranges: [[5, 6]],
  },
  {
    id: "clipping",
    measured: "master",
    status: "pass",
    values: [{ name: "overs", value: 0, unit: "count" }],
  },
];

let revision = 0;
let previews = 0;
export let doc: ProjectDocument | undefined;

/** The length of every file, set by the page before the screen asks for it. */
export const song = { frames: 0 };

/** The rows of Split start muted: unlike the faders of Mix, they would be heard. */
const muted = true;

function track(side: "raw" | "prep", id: string): TrackFile {
  const wav = files.find((f) => f.endsWith(`/${side}-${id}.wav`));
  if (!wav) throw new Error(`no ${side}-${id}.wav`);
  return {
    name: id,
    wav,
    channels: 2,
    frames: song.frames,
    sampleRate: 44_100,
    peaks: [],
  };
}

export async function invoke<T = unknown>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  return (await answer(command, args)) as T;
}

async function answer(
  command: string,
  args?: Record<string, unknown>,
): Promise<unknown> {
  if (command === "project_open" || command === "prep_tracks") {
    listing ??= real<{ dir: string }>("config").then((config) =>
      real<string[]>("list", { dir: config.dir }),
    );
    files = await listing;
  }
  if (command === "project_open") {
    doc ??= {
      schemaVersion: 7,
      hybridBus: null,
      id: "mix-check",
      name: "Mix check",
      sampleRate: 44_100,
      source: { path: "", sha256: "", durationSec: 0, lufsI: null },
      separation: null,
      prep: null,
      sections: [],
      view: {
        grid: { mode: "bars", bars: 8, seconds: 10 },
        showLoudnessLane: false,
      },
      master: null,
      export: { title: "", artist: "" },
      bpm: { value: 120, source: "user", firstBeatSec: 0 },
      tracks: IDS.map((id) => ({
        id,
        kind: id.startsWith("layer") ? "aux" : "stem",
        name: id,
        file: `${id}.wav`,
        offsetSec: 0,
        loop: { enabled: false },
        variant: "prepped",
        color: "stem.other",
        trimDb: 0,
        faderDb: null,
        pan: 0,
        hpf: { enabled: false, freqHz: 20 },
        lpf: { enabled: false, freqHz: 20_000 },
        mute: false,
        solo: false,
      })),
      updatedAt: "0",
    };
    return doc;
  }
  if (command === "project_save") {
    doc = args?.doc as ProjectDocument;
    return { saved: true, updatedAt: String(++revision) };
  }
  if (command === "prep_tracks") {
    return IDS.filter((id) => !id.startsWith("layer")).map((id): PrepTrack => ({
      id,
      name: id,
      role: "main",
      label: null,
      muted,
      variant: "prepped",
      raw: track("raw", id),
      prepped: track("prep", id),
      lufsI: { raw: -18, prepped: -12 },
    }));
  }
  if (command === "render_preview") {
    // A new name each time, as another sound has: nothing is found in the cache.
    const jobId = `preview-${String(++previews)}`;
    const wav = files.find((f) => f.endsWith("/exact.wav"));
    setTimeout(() => {
      emit("job://done", {
        jobId,
        result: {
          path: `${wav ?? ""}?${jobId}`,
          startSec: args?.startSec,
          durationSec: 30,
          lufsI: -14,
          truePeakDbtp: -1,
          mixLufsI: -18,
          shortTermMaxLufs: -12,
          lra: 4,
          songMixLufsI: -18,
          renderMs: 0,
        },
      });
    }, 1000);
    return { jobId };
  }
  if (command === "source_waveform") return track("raw", "drums");
  if (command === "mix_check_id") return "render";
  if (command === "mix_check") {
    const jobId = `check-${String(++previews)}`;
    setTimeout(() => {
      emit("job://done", {
        jobId,
        result: { renderId: "render", checks: CHECKS },
      });
    }, 1000);
    return { jobId };
  }
  if (command === "layer_file") return track("prep", String(args?.name));
  if (command === "prep_list_presets" || command === "prep_custom_failures") {
    return [];
  }
  // Split asks for more than the check needs; a rejection is an error it shows.
  if (/^(prep_|estimate_|source_|loudness_|layer_|hybrid_)/.test(command)) {
    throw new Error(`not in this check: ${command}`);
  }
  return real(command, args);
}
