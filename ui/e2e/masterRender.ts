/** Runs in the page: the Master screen's section (SPEC §4.7.3) on a stereo mix, rendered offline. */
import type { MasterSettings } from "../../contracts/src/project";
import { buildColour, COLOUR_LATENCY } from "../src/master/colour";
import { loadBusWorklet } from "../src/mix/hybridBus";
import { buildMasterSection, type Heard } from "../src/master/section";
import { channelsOf, RATE, runLate, type SignalSpec } from "./fixture";

type Stereo = [number[], number[]];

/**
 * With a little silence after it: Chromium stops a delay soon after its source has ended, with what
 * is still in it.
 */
function play(
  ctx: BaseAudioContext,
  channels: Float32Array[],
  to: AudioNode,
): void {
  const buffer = ctx.createBuffer(2, (channels[0]?.length ?? 0) + 2048, RATE);
  channels.forEach((c, i) => {
    buffer.copyToChannel(Float32Array.from(c), i);
  });
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.connect(to);
  source.start();
}

const both = (rendered: AudioBuffer, from = 0): Stereo => [
  Array.from(rendered.getChannelData(0).subarray(from)),
  Array.from(rendered.getChannelData(1).subarray(from)),
];

/**
 * The colour alone, brought back in time. With `joins`, `input` is the song from its sample
 * `joins.frame` on, which the chain is told when it has run for `joins.sec`, as at a seek.
 */
export async function renderColour(
  input: number[][],
  settings: MasterSettings,
  joins?: { sec: number; frame: number },
): Promise<Stereo> {
  const frames = input[0]?.length ?? 0;
  const ctx = new OfflineAudioContext(2, frames + COLOUR_LATENCY, RATE);
  await loadBusWorklet(ctx);
  const colour = buildColour(ctx, settings);
  play(
    ctx,
    input.map((c) => Float32Array.from(c)),
    colour.input,
  );
  colour.output.connect(ctx.destination);
  if (joins) {
    void ctx.suspend(joins.sec).then(async () => {
      colour.follow({ at: 0, frame: joins.frame });
      // The message has to reach the worklet before the rendering goes on.
      await new Promise((done) => setTimeout(done, 100));
      void ctx.resume();
    });
  }
  return both(await ctx.startRendering(), COLOUR_LATENCY);
}

export interface SectionScene {
  seconds: number;
  mix: SignalSpec;
  /** The exact preview's file, as long as the song; without it, there is none. */
  exact?: SignalSpec;
  settings: MasterSettings;
  gainDb?: number;
  /** How far behind the graph's start the mix is (a Hybrid Bus), in samples. */
  mixLatency?: number;
  first: Heard;
  steps?: {
    at: number;
    show?: { heard: Heard; gainDb: number };
    settings?: MasterSettings;
    gainDb?: number;
  }[];
  lateBlocks?: number;
}

export async function renderSection(
  scene: SectionScene,
): Promise<{ out: Stereo; latencySec: number }> {
  const frames = Math.round(scene.seconds * RATE);
  const ctx = new OfflineAudioContext(2, frames, RATE);
  await loadBusWorklet(ctx);
  runLate(ctx, scene.lateBlocks ?? 0);
  const mixLatencySec = (scene.mixLatency ?? 0) / RATE;
  const master = ctx.createDelay();
  master.delayTime.value = mixLatencySec;
  const section = buildMasterSection(ctx, master, () => mixLatencySec);
  section.output.connect(ctx.destination);
  section.set(scene.settings, scene.gainDb ?? 0);
  section.show(scene.first, 0);
  play(ctx, channelsOf(scene.mix, frames), master);
  if (scene.exact) play(ctx, channelsOf(scene.exact, frames), section.exact);
  for (const { at, show, settings, gainDb } of scene.steps ?? []) {
    void ctx.suspend(at).then(() => {
      if (settings) section.set(settings, gainDb ?? scene.gainDb ?? 0);
      if (show) section.show(show.heard, show.gainDb);
      void ctx.resume();
    });
  }
  const rendered = await ctx.startRendering();
  return { out: both(rendered), latencySec: section.latencySec };
}

/** How late the two nodes are whose latency no standard gives, in samples. */
export async function nodeLatencies(): Promise<{
  shaper: number;
  limiter: number;
}> {
  const at = 40_000;
  const measure = async (
    make: (ctx: BaseAudioContext) => AudioNode,
  ): Promise<number> => {
    const ctx = new OfflineAudioContext(1, at + 2048, RATE);
    const impulse = new Float32Array(at + 1);
    impulse[at] = 0.01;
    const node = make(ctx);
    play(ctx, [impulse, impulse], node);
    node.connect(ctx.destination);
    const out = (await ctx.startRendering()).getChannelData(0);
    let peak = 0;
    out.forEach((x, i) => {
      if (Math.abs(x) > Math.abs(out[peak] ?? 0)) peak = i;
    });
    return peak - at;
  };
  return {
    shaper: await measure((ctx) => {
      const shaper = ctx.createWaveShaper();
      shaper.curve = new Float32Array([-1, 0, 1]);
      shaper.oversample = "4x";
      return shaper;
    }),
    limiter: await measure((ctx) => ctx.createDynamicsCompressor()),
  };
}
