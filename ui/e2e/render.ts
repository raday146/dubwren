/** Runs in the page: renders the app's mix graph offline and hands the samples back. */
import {
  buildMixGraph,
  fadeOutVoice,
  startVoice,
  type StripSettings,
} from "../src/mix/graph";

export const RATE = 44_100;

export interface Signal {
  /** A sine of this frequency; without it, noise that never repeats. */
  hz?: number;
  amp: number;
  /** Start phase of a sine, in cycles. */
  phase?: number;
}

export interface Scene {
  seconds: number;
  tracks: StripSettings[];
  signals: Record<string, Signal>;
  /** The settings become these while the audio plays. */
  change?: { at: number; tracks: StripSettings[] };
  /** A track's voice is swapped for a new one on the same file, as a Raw/Prep switch does. */
  swap?: { at: number; id: string };
}

export function samples(
  { hz, amp, phase = 0 }: Signal,
  frames: number,
): Float32Array<ArrayBuffer> {
  let seed = 1;
  return Float32Array.from({ length: frames }, (_, i) => {
    if (hz)
      return (
        amp * Math.sin((2 * Math.PI * hz * i) / RATE + 2 * Math.PI * phase)
      );
    seed = (seed * 48_271) % 2_147_483_647;
    return amp * ((seed / 2_147_483_647) * 2 - 1);
  });
}

export async function render(scene: Scene): Promise<[number[], number[]]> {
  const frames = Math.round(scene.seconds * RATE);
  const ctx = new OfflineAudioContext(2, frames, RATE);
  const graph = buildMixGraph(ctx, scene.tracks);
  const voices = new Map(
    scene.tracks.map((t) => {
      const buffer = ctx.createBuffer(2, frames, RATE);
      const data = samples(scene.signals[t.id] ?? { amp: 0 }, frames);
      buffer.copyToChannel(data, 0);
      buffer.copyToChannel(data, 1);
      const voice = startVoice(ctx, buffer, graph.strip(t.id).input, {
        when: 0,
        offset: 0,
        level: 1,
      });
      return [t.id, { voice, buffer }];
    }),
  );
  const { change, swap } = scene;
  if (change) {
    void ctx.suspend(change.at).then(() => {
      graph.update(change.tracks);
      void ctx.resume();
    });
  }
  if (swap) {
    void ctx.suspend(swap.at).then(() => {
      const old = voices.get(swap.id);
      if (old) {
        // As the player does it: a start a little ahead, at the position of that moment.
        const when = ctx.currentTime + 0.05;
        startVoice(ctx, old.buffer, graph.strip(swap.id).input, {
          when,
          offset: when,
          level: 1,
          fade: true,
        });
        fadeOutVoice(old.voice, when);
      }
      void ctx.resume();
    });
  }
  const out = await ctx.startRendering();
  return [Array.from(out.getChannelData(0)), Array.from(out.getChannelData(1))];
}
