/** Runs in the page: the monitor section (SPEC §4.7.6) on a stereo signal, rendered offline. */
import { runLate } from "./fixture";
import { buildMonitor, type MonitorSetting } from "../src/mix/monitor";
import { resetMonitor, setMonitor } from "../src/mix/monitorPreference";
import { RATE, render, samples, type Scene, type Signal } from "./render";

export interface MonitorScene {
  seconds: number;
  left: Signal;
  right: Signal;
  initial: MonitorSetting;
  /** The setting becomes each of these while the audio plays. */
  changes?: { at: number; to: MonitorSetting }[];
  /** The audio thread takes every change this many render quanta late (`runLate`). */
  lateBlocks?: number;
}

export async function renderMonitor(
  scene: MonitorScene,
): Promise<[number[], number[]]> {
  const frames = Math.round(scene.seconds * RATE);
  const ctx = new OfflineAudioContext(2, frames, RATE);
  runLate(ctx, scene.lateBlocks ?? 0);
  // Stands where the mixer's master bus does.
  const master = ctx.createGain();
  const monitor = buildMonitor(ctx, master, ctx.destination, scene.initial);
  const buffer = ctx.createBuffer(2, frames, RATE);
  buffer.copyToChannel(samples(scene.left, frames), 0);
  buffer.copyToChannel(samples(scene.right, frames), 1);
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.connect(master);
  source.start();
  for (const change of scene.changes ?? []) {
    void ctx.suspend(change.at).then(() => {
      monitor.set(change.to);
      void ctx.resume();
    });
  }
  const out = await ctx.startRendering();
  return [Array.from(out.getChannelData(0)), Array.from(out.getChannelData(1))];
}

/**
 * The mix as a render makes it (`buildMixGraph`, the preview's offline path, which the engine's
 * `render.mix` matches), while the app's monitor preference is `setting`. The monitor section is
 * listening only (§4.7.6): it must not reach a render.
 */
export async function renderMixUnderMonitor(
  scene: Scene,
  setting: MonitorSetting,
): Promise<[number[], number[]]> {
  setMonitor(setting);
  try {
    return await render(scene);
  } finally {
    resetMonitor();
  }
}
