/** Runs in the page: the mix graph with a Hybrid Bus and its duck (SPEC §4.8.13), rendered offline. */
import type { HybridBus } from "../../contracts/src/project";
import {
  buildMixGraph,
  startVoice,
  type StripSettings,
} from "../src/mix/graph";
import { BUS_LATENCY_D, loadBusWorklet } from "../src/mix/hybridBus";
import { startRule } from "../src/mix/placement";
import { channelsOf, RATE, runLate, type SignalSpec } from "./fixture";

export interface DuckScene {
  seconds: number;
  tracks: StripSettings[];
  /** The signal of each stem, by track id. */
  sources: Record<string, SignalSpec>;
  bus: HybridBus;
  /** The key track's seam-treated loop file (§4.4.4): a looping layer, outside the bus. */
  key?: { id: string; period: number[][] };
  /** The control file's one period (H2): scheduled exactly as the key track is. */
  control: number[];
  /** Where the key track, and so its control file, is placed. */
  offsetSec: number;
  /**
   * At each of these seconds the graph is brought onto other tracks, as `Guide | Loop` does, or
   * onto another bus.
   */
  updates?: { at: number; tracks?: StripSettings[]; bus?: HybridBus }[];
  /** The audio thread takes every change this many render quanta late (`runLate`). */
  lateBlocks?: number;
}

function buffer(ctx: BaseAudioContext, data: ArrayLike<number>[]): AudioBuffer {
  const out = ctx.createBuffer(data.length, data[0]?.length ?? 1, RATE);
  data.forEach((c, i) => {
    out.copyToChannel(Float32Array.from(c), i);
  });
  return out;
}

export interface DuckRender {
  /** The graph's output, D frames longer than the song. */
  out: number[][];
  latency: number;
}

export async function renderDuck(scene: DuckScene): Promise<DuckRender> {
  const frames = Math.round(scene.seconds * RATE);
  const latency = BUS_LATENCY_D;
  const ctx = new OfflineAudioContext(2, frames + latency, RATE);
  runLate(ctx, scene.lateBlocks ?? 0);
  await loadBusWorklet(ctx);
  const graph = buildMixGraph(ctx, scene.tracks, scene.bus);
  for (const [id, spec] of Object.entries(scene.sources)) {
    startVoice(
      ctx,
      buffer(ctx, channelsOf(spec, frames)),
      graph.strip(id).input,
      {
        when: 0,
        offset: 0,
        level: 1,
      },
    );
  }
  // The aux layer's scheduling, for the key track and the control file alike: the player's own
  // start rule, which puts the placement on a whole sample (§4.8.14).
  const layer = (
    data: ArrayLike<number>[],
    to: AudioNode | AudioParam,
  ): void => {
    const lengthSec = (data[0]?.length ?? 0) / RATE;
    const { offsetSec } = scene;
    const start = startRule(
      0,
      { offsetSec, loopSec: lengthSec, lengthSec },
      scene.seconds,
    );
    if (!start) return;
    startVoice(ctx, buffer(ctx, data), to, {
      when: start.delay,
      offset: start.offset,
      level: 1,
      loop: true,
    });
  };
  if (scene.key) layer(scene.key.period, graph.strip(scene.key.id).input);
  for (const id of scene.bus.duckTargetIds) {
    const control = graph.duckControl(id);
    if (control) layer([scene.control], control);
  }
  for (const { at, tracks, bus } of scene.updates ?? []) {
    void ctx.suspend(at).then(() => {
      graph.update(tracks ?? scene.tracks, bus ?? scene.bus);
      void ctx.resume();
    });
  }
  const rendered = await ctx.startRendering();
  return {
    out: [
      Array.from(rendered.getChannelData(0)),
      Array.from(rendered.getChannelData(1)),
    ],
    latency,
  };
}
