/** Runs in the page: `Guide | Loop` as the Mix screen does it, the two gates moved mid-render. */
import {
  buildMixGraph,
  startVoice,
  type StripSettings,
} from "../src/mix/graph";
import { listenTo, type Side } from "../src/loop/drumLoop";
import { startRule } from "../src/mix/placement";
import { RATE } from "./fixture";

export interface AbScene {
  seconds: number;
  /** The guide and the loop as the document has them; its `mute` flags are never changed. */
  guide: StripSettings;
  loop: StripSettings;
  /** Where the loop sits on the timeline, and its period in samples. */
  offsetSec: number;
  periodFrames: number;
  /** Both play this sine; one whole period holds a whole number of its cycles. */
  hz: number;
  amp: number;
  /** The loop is this many samples later than the guide's own phase (0: sample-aligned). */
  skewFrames?: number;
  /** At each of these seconds the other half of `Guide | Loop` is picked, the first one `guide`. */
  switches: number[];
}

const sine = (hz: number, amp: number, frames: number, from: number) =>
  Float32Array.from(
    { length: frames },
    (_, i) => amp * Math.sin((2 * Math.PI * hz * (i + from)) / RATE),
  );

export async function renderAb(scene: AbScene): Promise<number[]> {
  const frames = Math.round(scene.seconds * RATE);
  const ctx = new OfflineAudioContext(2, frames, RATE);
  const graph = buildMixGraph(ctx, [scene.guide, scene.loop]);
  const stereo = (
    data: Float32Array<ArrayBuffer>,
    length: number,
  ): AudioBuffer => {
    const buffer = ctx.createBuffer(2, length, RATE);
    buffer.copyToChannel(data, 0);
    buffer.copyToChannel(data, 1);
    return buffer;
  };
  startVoice(
    ctx,
    stereo(sine(scene.hz, scene.amp, frames, 0), frames),
    graph.strip(scene.guide.id).input,
    { when: 0, offset: 0, level: 1 },
  );
  const skew = scene.skewFrames ?? 0;
  const period = stereo(
    sine(scene.hz, scene.amp, scene.periodFrames, skew),
    scene.periodFrames,
  );
  const start = startRule(
    0,
    {
      offsetSec: scene.offsetSec,
      loopSec: scene.periodFrames / RATE,
      lengthSec: scene.periodFrames / RATE,
    },
    scene.seconds,
  );
  if (start) {
    startVoice(ctx, period, graph.strip(scene.loop.id).input, {
      when: start.delay,
      offset: start.offset,
      level: 1,
      loop: true,
      stopAt: start.stopAfter,
    });
  }
  const saved = [scene.guide, scene.loop];
  let side: Side = "loop";
  scene.switches.forEach((at) => {
    void ctx.suspend(at).then(() => {
      side = side === "loop" ? "guide" : "loop";
      graph.update(listenTo(saved, scene.guide.id, scene.loop.id, side));
      void ctx.resume();
    });
  });
  const out = await ctx.startRendering();
  return Array.from(out.getChannelData(0));
}
