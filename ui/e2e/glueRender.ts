/** Runs in the page: the glue compressor's worklet (SPEC §4.8.13) on its own, rendered offline. */
import type { HybridBus } from "../../contracts/src/project";
import { Glue } from "../src/mix/glue";
import { loadBusWorklet } from "../src/mix/hybridBus";
import { RATE } from "./fixture";
import kernels from "virtual:dsp-kernels";

export type GlueSettings = HybridBus["glue"];

/** `left` and `right` through a glue worklet under `settings`, 128-frame quanta. */
export async function renderGlue(
  left: number[],
  right: number[],
  settings: GlueSettings,
): Promise<number[][]> {
  const ctx = new OfflineAudioContext(2, left.length, RATE);
  await loadBusWorklet(ctx);
  if (!kernels)
    throw new Error("The kernels' WASM is not built: `just build-wasm`.");
  const glue = new Glue(ctx, kernels);
  glue.apply(settings, true);
  const input = ctx.createBuffer(2, left.length, RATE);
  input.copyToChannel(Float32Array.from(left), 0);
  input.copyToChannel(Float32Array.from(right), 1);
  const source = ctx.createBufferSource();
  source.buffer = input;
  source.connect(glue.node);
  glue.node.connect(ctx.destination);
  source.start();
  const out = await ctx.startRendering();
  return [Array.from(out.getChannelData(0)), Array.from(out.getChannelData(1))];
}

/** What the compressor reports if its kernel cannot start in the worklet, or `null`. */
export async function glueError(): Promise<string | null> {
  const ctx = new OfflineAudioContext(2, 128, RATE);
  await loadBusWorklet(ctx);
  if (!kernels)
    throw new Error("The kernels' WASM is not built: `just build-wasm`.");
  let error: string | null = null;
  const glue = new Glue(ctx, kernels, (message) => {
    error = message;
  });
  glue.node.connect(ctx.destination);
  await ctx.startRendering();
  // The processor's message is queued before the render ends; let it arrive.
  await new Promise((done) => setTimeout(done, 100));
  return error;
}
