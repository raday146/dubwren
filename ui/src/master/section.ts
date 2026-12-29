/**
 * What the Master screen adds to the mixer's graph (SPEC §4.7.3): the mix, the live preview of the
 * mastered song, and the exact preview, side by side and in time with each other, with one of them
 * heard.
 *
 *   mix ─┬─ delay ───────────────────────────────── gate ─┐
 *        └─ colour → loudness → stand-in limiter ── gate ─┼─ output
 *   exact file ── delay ─────────────────────────── gate ─┘
 *
 * `output` goes on to the monitor section, and is what the master's meters read.
 */

import type { MasterSettings } from "../../../contracts/src/project";
import { busWorkletReady, loadBusWorklet } from "../mix/hybridBus";
import { ramp, RAMP_SEC, toGain } from "../mix/params";
import { SAMPLE_RATE } from "../mix/rules";
import {
  buildColour,
  COLOUR_LATENCY,
  needsWorklet,
  WOBBLE_DOWN,
  type Colour,
  type SongClock,
} from "./colour";
import { stable } from "./level";

/** How late a `DynamicsCompressorNode` is, in samples: its fixed 6 ms of look-ahead. */
export const LIMITER_LATENCY = 264;
/** How far the sound is behind the mix, in every mode. */
export const SECTION_LATENCY_SEC =
  (COLOUR_LATENCY + LIMITER_LATENCY) / SAMPLE_RATE;

const LIMITER_RATIO = 20;
/** A new chain runs this long before it is heard: its filters settle on the sound. */
const SETTLE_SEC = 0.15;
/** Two chains are out of step by their wow, so they fade a little longer than a gain ramps. */
const FADE_SEC = 0.03;

export type Heard = "mix" | "live" | "exact";

export interface MasterSection {
  output: AudioNode;
  /** The live preview before it is matched, for a meter that compares it with the mix. */
  live: AudioNode;
  /** Where the exact preview's file plays into, at its place in the song. */
  exact: AudioNode;
  latencySec: number;
  /** The live preview's settings, and the gain (auto gain and loudness) before its limiter. */
  set: (settings: MasterSettings, gainDb: number) => void;
  /** Crossfades to one of the three, at these gains (the loudness match). */
  show: (heard: Heard, gainDb: number) => void;
  /** The mix plays the song's `songSec` at the clock's `at`. */
  follow: (at: number, songSec: number) => void;
}

/** What `DynamicsCompressorNode` adds by itself with a hard knee (the standard's formula). */
function makeupDb(thresholdDb: number): number {
  return -0.6 * thresholdDb * (1 - 1 / LIMITER_RATIO);
}

export function buildMasterSection(
  ctx: BaseAudioContext,
  mix: AudioNode,
  /** How far `mix` is behind the graph's start: the Hybrid Bus's D (§4.4.3). */
  mixLatencySec: () => number,
  onError: (message: string) => void = () => undefined,
): MasterSection {
  const gate = (): GainNode => {
    const node = ctx.createGain();
    node.gain.value = 0;
    return node;
  };
  const output = ctx.createGain();
  const gates: Record<Heard, GainNode> = {
    mix: gate(),
    live: gate(),
    exact: gate(),
  };
  Object.values(gates).forEach((node) => node.connect(output));

  const waiting = ctx.createDelay();
  waiting.delayTime.value = SECTION_LATENCY_SEC;
  mix.connect(waiting).connect(gates.mix);

  const exact = ctx.createDelay();
  exact.connect(gates.exact);

  const loudness = ctx.createGain();
  const limiter = ctx.createDynamicsCompressor();
  limiter.knee.value = 0;
  limiter.ratio.value = LIMITER_RATIO;
  limiter.attack.value = 0.001;
  // It opens from silence at the speed of its release: at once, before the first sound.
  limiter.release.setValueAtTime(0.001, 0);
  const live = ctx.createGain();
  loudness.connect(limiter).connect(live).connect(gates.live);

  let settings: MasterSettings | null = null;
  let current: { colour: Colour; fade: GainNode; key: string } | null = null;
  /** The clock time from which the newest chain is heard alone. */
  let busyUntil = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retired: (() => void)[] = [];
  let song: SongClock | null = null;
  /** Both chains that may be heard follow the transport. */
  const chains = new Set<Colour>();

  const sweep = (): void => {
    retired.forEach((dispose) => {
      dispose();
    });
    retired = [];
  };

  const swap = (): void => {
    clearTimeout(timer);
    timer = undefined;
    // A context that was closed has let go of all this by itself.
    if (!settings || ctx.state === "closed") return;
    const key = stable([
      settings.inputTrimDb,
      settings.saturation,
      settings.shelves,
      settings.wowFlutter,
      settings.stereo,
      settings.gainDrift,
    ]);
    if (key === current?.key) return;
    if (needsWorklet(settings) && !busWorkletReady(ctx)) {
      // The chain that plays stays until the worklet is there.
      loadBusWorklet(ctx).then(swap, (err: unknown) => {
        onError(`The live preview could not start: ${String(err)}`);
      });
      return;
    }
    if (settings.wowFlutter.enabled && !needsWorklet(settings)) {
      onError(WOBBLE_DOWN);
    }
    const now = ctx.currentTime;
    if (now < busyUntil) {
      // A drag asks for many: the chain that comes in is let in, then the newest follows.
      timer = setTimeout(swap, (busyUntil - now) * 1000 + 10);
      return;
    }
    sweep();
    const colour = buildColour(ctx, settings, song);
    chains.add(colour);
    const fade = ctx.createGain();
    mix.connect(colour.input);
    colour.output.connect(fade).connect(loudness);
    const old = current;
    current = { colour, fade, key };
    if (!old) return;
    const dispose = (): void => {
      mix.disconnect(old.colour.input);
      old.colour.dispose();
      chains.delete(old.colour);
      old.fade.disconnect();
    };
    // Nothing has sounded yet, so nothing has to be faded.
    if (now === 0) {
      dispose();
      return;
    }
    const start = now + SETTLE_SEC;
    busyUntil = start + FADE_SEC;
    fade.gain.setValueAtTime(0, 0);
    fade.gain.setValueAtTime(0, start);
    fade.gain.linearRampToValueAtTime(1, busyUntil);
    old.fade.gain.setValueAtTime(1, start);
    old.fade.gain.linearRampToValueAtTime(0, busyUntil);
    retired.push(dispose);
  };

  return {
    output,
    live,
    exact,
    latencySec: SECTION_LATENCY_SEC,
    follow: (at, songSec) => {
      // What reaches the chain is as far behind the transport as the mix is.
      song = {
        at: Math.round(at * ctx.sampleRate),
        frame: Math.round((songSec - mixLatencySec()) * SAMPLE_RATE),
      };
      for (const chain of chains) chain.follow(song);
    },
    set: (next, gainDb) => {
      const fresh = settings === null || ctx.currentTime === 0;
      settings = next;
      const { ceilingDbtp, releaseMs } = next.limiter;
      ramp(ctx, limiter.threshold, ceilingDbtp, fresh);
      ramp(ctx, live.gain, toGain(-makeupDb(ceilingDbtp)), fresh);
      limiter.release.setValueAtTime(
        releaseMs / 1000,
        Math.max(ctx.currentTime, RAMP_SEC * 3),
      );
      ramp(ctx, loudness.gain, toGain(gainDb), fresh);
      swap();
    },
    show: (heard, gainDb) => {
      const fresh = ctx.currentTime === 0;
      if (heard === "exact") {
        // Its gate is shut whenever this changes: another bus is another song, and an old file.
        exact.delayTime.value = SECTION_LATENCY_SEC + mixLatencySec();
      }
      for (const [name, node] of Object.entries(gates)) {
        ramp(ctx, node.gain, name === heard ? toGain(gainDb) : 0, fresh);
      }
    },
  };
}
