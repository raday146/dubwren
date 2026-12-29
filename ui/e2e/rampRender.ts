/** Runs in the page: `ramp` (SPEC §4.8.13) on a constant, so that the output is the gain itself. */
import { ramp } from "../src/mix/params";
import { RATE, runLate } from "./fixture";

export interface RampScene {
  seconds: number;
  /** The audio thread takes every change this many render quanta late (`runLate`). */
  lateBlocks: number;
  /** The gain starts at 0 and ramps to each `value`; several at one time go in order. */
  changes: { at: number; values: number[] }[];
}

export async function renderRamp(scene: RampScene): Promise<number[]> {
  const ctx = new OfflineAudioContext(1, scene.seconds * RATE, RATE);
  runLate(ctx, scene.lateBlocks);
  const source = ctx.createConstantSource();
  const node = ctx.createGain();
  source.connect(node);
  node.connect(ctx.destination);
  source.start();
  ramp(ctx, node.gain, 0, true);
  for (const { at, values } of scene.changes) {
    void ctx.suspend(at).then(() => {
      for (const value of values) ramp(ctx, node.gain, value, false);
      void ctx.resume();
    });
  }
  return Array.from((await ctx.startRendering()).getChannelData(0));
}
