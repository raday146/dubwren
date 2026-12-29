/** Runs in the page: impulses through the mix graph's Hybrid Bus room (SPEC §4.8.13). */
import type { HybridBus } from "../../contracts/src/project";
import {
  buildMixGraph,
  startVoice,
  type StripSettings,
} from "../src/mix/graph";
import { BUS_LATENCY_D, loadBusWorklet } from "../src/mix/hybridBus";
import { RATE } from "./fixture";

/** One impulse, with its own height on each channel. */
export interface Impulse {
  at: number;
  left: number;
  right: number;
}

export interface RoomScene {
  seconds: number;
  tracks: StripSettings[];
  /** Silence with these impulses, per track id. */
  impulses: Record<string, Impulse[]>;
  bus: HybridBus;
}

/** The graph's output with the D leading frames of the bus trimmed, as a render is. */
export async function renderRoom(scene: RoomScene): Promise<number[][]> {
  const frames = Math.round(scene.seconds * RATE);
  const ctx = new OfflineAudioContext(2, frames + BUS_LATENCY_D, RATE);
  await loadBusWorklet(ctx);
  const graph = buildMixGraph(ctx, scene.tracks, scene.bus);
  for (const t of scene.tracks) {
    const buffer = ctx.createBuffer(2, frames, RATE);
    const [left, right] = [0, 1].map((c) => buffer.getChannelData(c));
    for (const { at, left: l, right: r } of scene.impulses[t.id] ?? []) {
      if (left) left[at] = l;
      if (right) right[at] = r;
    }
    startVoice(ctx, buffer, graph.strip(t.id).input, {
      when: 0,
      offset: 0,
      level: 1,
    });
  }
  const rendered = await ctx.startRendering();
  return [0, 1].map((c) =>
    Array.from(rendered.getChannelData(c).subarray(BUS_LATENCY_D)),
  );
}
