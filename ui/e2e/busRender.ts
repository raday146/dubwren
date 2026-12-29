/** Runs in the page: the mix graph with a Hybrid Bus (SPEC §4.8.13), rendered offline. */
import type { HybridBus } from "../../contracts/src/project";
import {
  buildMixGraph,
  startVoice,
  type StripSettings,
} from "../src/mix/graph";
import { BUS_LATENCY_D, loadBusWorklet } from "../src/mix/hybridBus";
import { channelsOf, RATE, runLate, type SignalSpec } from "./fixture";

/** A signal from a spec, or silence with one impulse. */
export type BusSource =
  { signal: SignalSpec } | { impulses: { at: number; amp: number }[] };

export interface BusScene {
  /** The song's length: what a render is, once D is trimmed. */
  seconds: number;
  tracks: StripSettings[];
  sources: Record<string, BusSource>;
  bus: HybridBus | null;
  /** The bus becomes this while the audio plays. */
  changes?: { at: number; bus: HybridBus | null }[];
  /** The bus worklet never loads: what the graph plays like until it has. */
  neverLoads?: boolean;
  /** The audio thread takes every change this many render quanta late (`runLate`). */
  lateBlocks?: number;
}

function buffer(
  ctx: OfflineAudioContext,
  source: BusSource,
  frames: number,
): AudioBuffer {
  const data =
    "signal" in source
      ? channelsOf(source.signal, frames)
      : [new Float32Array(frames), new Float32Array(frames)];
  if ("impulses" in source) {
    for (const { at, amp } of source.impulses) {
      for (const c of data) c[at] = amp;
    }
  }
  const out = ctx.createBuffer(data.length, frames, RATE);
  data.forEach((c, i) => {
    out.copyToChannel(c as Float32Array<ArrayBuffer>, i);
  });
  return out;
}

export interface BusRender {
  /** The graph's output, D frames longer than the song when there is a bus. */
  out: number[][];
  /** D: how many leading frames a bus adds. */
  latency: number;
}

export async function renderBus(scene: BusScene): Promise<BusRender> {
  const frames = Math.round(scene.seconds * RATE);
  const latency = scene.bus ? BUS_LATENCY_D : 0;
  const ctx = new OfflineAudioContext(2, frames + latency, RATE);
  runLate(ctx, scene.lateBlocks ?? 0);
  if (scene.neverLoads)
    ctx.audioWorklet.addModule = () => new Promise(() => {});
  else await loadBusWorklet(ctx);
  const graph = buildMixGraph(ctx, scene.tracks, scene.bus);
  for (const t of scene.tracks) {
    const source = scene.sources[t.id];
    if (!source) continue;
    startVoice(ctx, buffer(ctx, source, frames), graph.strip(t.id).input, {
      when: 0,
      offset: 0,
      level: 1,
    });
  }
  for (const change of scene.changes ?? []) {
    void ctx.suspend(change.at).then(() => {
      graph.update(scene.tracks, change.bus);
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

/** What `loadBusWorklet` leaves callable: a WebAssembly module compiled inside the worklet. */
export async function callWasm(
  bytes: number[],
  fn: string,
  args: number[],
): Promise<{ exports: string[]; result: number }> {
  const ctx = new OfflineAudioContext(2, 128, RATE);
  await loadBusWorklet(ctx);
  const node = new AudioWorkletNode(ctx, "bus-wasm", {
    processorOptions: { bytes: Uint8Array.from(bytes) },
  });
  const next = (): Promise<Record<string, unknown>> =>
    new Promise((done) => {
      node.port.onmessage = (event: MessageEvent<Record<string, unknown>>) => {
        done(event.data);
      };
    });
  const ready = await next();
  const answer = next();
  node.port.postMessage({ call: fn, args });
  return {
    exports: ready.exports as string[],
    result: (await answer).result as number,
  };
}
