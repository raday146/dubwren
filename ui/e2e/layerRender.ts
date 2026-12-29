/** Runs in the page: renders mix tracks, layers included, as the player plays them. */
import {
  buildMixGraph,
  startVoice,
  type StripSettings,
} from "../src/mix/graph";
import { startRule } from "../src/mix/placement";
import { channelsOf, RATE, seamExcessDb, type SignalSpec } from "./fixture";

export interface PlacedTrack extends StripSettings {
  offsetSec: number;
}

/** What a track plays: made in the page from a spec, or the samples of a file the engine wrote. */
export type Source =
  | { signal: SignalSpec; frames: number; loop?: false }
  | { samples: number[][]; loop: boolean };

export interface LayerScene {
  /** The song's length: what the stems are, and where layers are cut. */
  seconds: number;
  tracks: PlacedTrack[];
  sources: Record<string, Source>;
}

function bufferOf(ctx: OfflineAudioContext, source: Source): AudioBuffer {
  const data =
    "signal" in source
      ? channelsOf(source.signal, source.frames)
      : source.samples.map((c) => Float32Array.from(c));
  const first = data[0] ?? new Float32Array(0);
  const buffer = ctx.createBuffer(data.length, first.length, RATE);
  data.forEach((c, i) => {
    buffer.copyToChannel(c as Float32Array<ArrayBuffer>, i);
  });
  return buffer;
}

/** The mix of `scene` from the start of the song, by the player's own start rule (§4.4.4). */
export async function renderScene(scene: LayerScene): Promise<number[][]> {
  const frames = Math.round(scene.seconds * RATE);
  const ctx = new OfflineAudioContext(2, frames, RATE);
  const graph = buildMixGraph(ctx, scene.tracks);
  for (const track of scene.tracks) {
    const source = scene.sources[track.id];
    if (!source) continue;
    const buffer = bufferOf(ctx, source);
    const sec = buffer.length / RATE;
    const aux = track.kind === "aux";
    const start = aux
      ? startRule(
          0,
          {
            offsetSec: track.offsetSec,
            loopSec: source.loop ? sec : null,
            lengthSec: sec,
          },
          scene.seconds,
        )
      : { delay: 0, offset: 0, stopAfter: undefined };
    if (!start) continue;
    startVoice(ctx, buffer, graph.strip(track.id).input, {
      when: start.delay,
      offset: start.offset,
      level: 1,
      loop: source.loop === true,
      stopAt: start.stopAfter,
    });
  }
  const out = await ctx.startRendering();
  return [Array.from(out.getChannelData(0)), Array.from(out.getChannelData(1))];
}

export interface SeamCase {
  /** The engine's treated loop, and the raw region it came from. */
  treated: number[][];
  raw: number[][];
  /** The treated loop's period, and the mode's ramp length. */
  period: number;
  n: number;
  repeats?: number;
}

const FLAT: PlacedTrack = {
  id: "bed",
  kind: "aux",
  trimDb: 0,
  faderDb: 0,
  pan: 0,
  hpf: { enabled: false, freqHz: 20 },
  lpf: { enabled: false, freqHz: 20_000 },
  mute: false,
  solo: false,
  offsetSec: 0,
};

async function loopLeft(
  samples: number[][],
  period: number,
): Promise<number[]> {
  const seconds = (4 * period + 2000) / RATE;
  const out = await renderScene({
    seconds,
    tracks: [FLAT],
    sources: { bed: { samples, loop: true } },
  });
  return out[0] ?? [];
}

/** The seam gates of §4.4.4 in preview: the treated loop's seams, and the untreated ones. */
export async function seamGates(
  cases: SeamCase[],
): Promise<{ treated: number; untreated: number }[]> {
  const results: { treated: number; untreated: number }[] = [];
  for (const c of cases) {
    const treated = await loopLeft(c.treated, c.period);
    const untreated = await loopLeft(c.raw, c.period);
    results.push({
      treated: seamExcessDb(treated, c.period, c.n),
      untreated: seamExcessDb(untreated, c.period, c.n),
    });
  }
  return results;
}

/** Where each of `repeats` periods of a looping layer has its loudest sample. */
export async function loudestPerPeriod({
  samples,
  repeats,
}: {
  samples: number[][];
  repeats: number;
}): Promise<number[]> {
  const period = samples[0]?.length ?? 1;
  const seconds = (repeats * period) / RATE;
  const out = await renderScene({
    seconds,
    tracks: [FLAT],
    sources: { bed: { samples, loop: true } },
  });
  const left = out[0] ?? [];
  return Array.from({ length: repeats }, (_, k) => {
    const part = left.slice(k * period, (k + 1) * period).map(Math.abs);
    return part.indexOf(Math.max(...part));
  });
}
