/**
 * The colour of the mastering chain in Web Audio (SPEC §4.7.3): saturation, the two shelves, wow
 * and flutter, stereo character with console tolerance, and gain drift. An approximation, but for
 * wow and flutter and gain drift, which are the engine's own kernels at the song's own position,
 * and for the shelves, console tolerance and the DC blocker, which have the engine's own
 * coefficients. Gain drift runs right after wobble: it is the same on both channels and slow, so
 * its place before or after the stereo character is not heard.
 *
 * A chain is built for one group of settings and never changed: curves and `IIRFilterNode`s cannot
 * be, not without a click. Another group is another chain, faded in (`section.ts`).
 */

import kernels from "virtual:dsp-kernels";

import type { MasterSettings } from "../../../contracts/src/project";
import { toGain } from "../mix/params";
import { SAMPLE_RATE } from "../mix/rules";

/**
 * How late `WaveShaperNode` with `oversample: "4x"` is, in samples. No standard says so; Chromium
 * and WebKit agree (`master.audio.ts`, and the memory check in the app's own webview).
 */
export const SHAPER_LATENCY = 192;
/**
 * Where the modulated delay rests: more than the deepest wow and flutter takes in the kernel (166
 * samples of swing and 17 to fill in between them).
 */
const WOW_REST = 192;
/** The engine's seeds for the random movements (`mastering.py`). */
const WOW_SEED = 1;
const DRIFT_SEED = 2;
/** How late the engine's own oversampling is (`oversample.py`): its kernels count from there. */
const ENGINE_SHAPER_LATENCY = 54;

/** What the user is told when the kernel is not there: the preview plays on, without wobble. */
export const WOBBLE_DOWN =
  "The live preview plays without Wobble and Movement: its WebAssembly is not built.";

/** Whether a chain with these settings needs the bus worklet in its context. */
export function needsWorklet({
  wowFlutter,
  gainDrift,
}: MasterSettings): boolean {
  return (
    kernels !== null &&
    (wowFlutter.enabled || (gainDrift.enabled && gainDrift.depthDb > 0))
  );
}

/** Where in the song a chain's input is: at the clock's sample `at` it is the song's `frame`. */
export interface SongClock {
  at: number;
  frame: number;
}

/** How late every chain is, whatever is on, so that one can be faded into another. */
export const COLOUR_LATENCY = SHAPER_LATENCY + WOW_REST;

const TUBE_BIAS = 0.15;
const DC_HZ = 5;
const TONE_HZ = 10_000;
const BELLS_HZ = [100, 1000, 8000];
const BELL_Q = 0.7;
const BELL_DB = 0.25;
const ALLPASS_HZ = 18_000;
const ALLPASS_SHIFT = 0.08;

/** A mix may go over full scale; a `WaveShaperNode` clips outside −1..1, so it gets a part. */
const SHAPER_RANGE = 4;
const CURVE_POINTS = 2 ** 14 + 1;

type Saturation = MasterSettings["saturation"];

/** The engine's curves (§4.7.2): 0 stays 0 and 1 stays 1. */
export function shape({
  type,
  driveDb,
}: Pick<Saturation, "type" | "driveDb">): (x: number) => number {
  const k = toGain(driveDb);
  const bias = type === "tube" ? TUBE_BIAS : 0;
  const rest = Math.tanh(k * bias);
  const scale = Math.tanh(k * (1 + bias)) - rest;
  return (x) => (Math.tanh(k * (x + bias)) - rest) / scale;
}

/** `y[n] = (x[n] − x[n−1])/(1+t) + ((1−t)/(1+t))·y[n−1]`, as `IIRFilterNode` takes it. */
export function dcBlocker(rate: number): {
  feedforward: number[];
  feedback: number[];
} {
  const t = Math.tan((Math.PI * DC_HZ) / rate);
  return {
    feedforward: [1 / (1 + t), -1 / (1 + t)],
    feedback: [1, (t - 1) / (1 + t)],
  };
}

function* mulberry32(seed: number): Generator<number, never> {
  let a = seed;
  for (;;) {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    yield ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  }
}

/** How far the left channel is off; the right one is off by the opposite. */
export function consoleTolerance(
  seed: number,
  amountPct: number,
): { bellsDb: number[]; cornerShift: number } {
  const draw = mulberry32(seed);
  const amount = amountPct / 100;
  const bellsDb = BELLS_HZ.map(
    () => BELL_DB * amount * (2 * draw.next().value - 1),
  );
  const sign = draw.next().value < 0.5 ? 1 : -1;
  return { bellsDb, cornerShift: ALLPASS_SHIFT * amount * sign };
}

/**
 * About how much louder saturation makes a mix whose RMS is `rms`, turned round: the engine
 * measures this over the song. Taken over a bell curve of amplitudes, which music is near.
 */
export function autoGainDb(saturation: Saturation, rms: number): number {
  if (!saturation.enabled || !saturation.autoGain || rms <= 0) return 0;
  const curve = shape(saturation);
  const wet = saturation.mixPct / 100;
  let weights = 0;
  let mean = 0;
  let before = 0;
  let after = 0;
  for (let z = -5; z <= 5; z += 0.05) {
    const weight = Math.exp((-z * z) / 2);
    const x = z * rms;
    const y = (1 - wet) * x + wet * curve(x);
    weights += weight;
    mean += weight * y;
    before += weight * x * x;
    after += weight * y * y;
  }
  // The DC blocker takes the offset away.
  const power = after - (mean * mean) / weights;
  return 10 * Math.log10(before / power);
}

export interface Colour {
  input: AudioNode;
  /** Stereo, `COLOUR_LATENCY` samples late. */
  output: AudioNode;
  /** The transport has started or moved: wobble and movement go with it. */
  follow: (song: SongClock) => void;
  dispose: () => void;
}

/** For `needsWorklet` settings, `loadBusWorklet(ctx)` must be done. */
export function buildColour(
  ctx: BaseAudioContext,
  settings: MasterSettings,
  song: SongClock | null = null,
): Colour {
  const { saturation, wowFlutter, stereo, gainDrift } = settings;
  const nodes: AudioNode[] = [];
  const keep = <N extends AudioNode>(node: N): N => {
    nodes.push(node);
    return node;
  };
  const gain = (value: number): GainNode => {
    const node = keep(ctx.createGain());
    node.gain.value = value;
    return node;
  };
  const late = (samples: number): DelayNode => {
    const node = keep(ctx.createDelay());
    node.delayTime.value = samples / SAMPLE_RATE;
    return node;
  };
  const input = gain(toGain(settings.inputTrimDb));
  input.channelCount = 2;
  input.channelCountMode = "explicit";

  // Saturation: the dry signal waits for the oversampled one.
  const wet = saturation.enabled ? saturation.mixPct / 100 : 0;
  const saturated = gain(1);
  input
    .connect(late(SHAPER_LATENCY))
    .connect(gain(1 - wet))
    .connect(saturated);
  if (wet > 0) {
    const curve = shape(saturation);
    const shaper = keep(ctx.createWaveShaper());
    const half = (CURVE_POINTS - 1) / 2;
    shaper.curve = Float32Array.from({ length: CURVE_POINTS }, (_, i) =>
      curve((SHAPER_RANGE * (i - half)) / half),
    );
    shaper.oversample = "4x";
    const { feedforward, feedback } = dcBlocker(ctx.sampleRate);
    const dc = keep(ctx.createIIRFilter(feedforward, feedback));
    const tone = keep(ctx.createBiquadFilter());
    tone.type = "highshelf";
    tone.frequency.value = TONE_HZ;
    tone.gain.value = saturation.type === "tape" ? saturation.toneDb : 0;
    input
      .connect(gain(1 / SHAPER_RANGE))
      .connect(shaper)
      .connect(dc)
      .connect(tone)
      .connect(gain(wet))
      .connect(saturated);
  }

  // The shelves, as the engine computes them (`shelf_coefficients`).
  const { shelves } = settings;
  let toned: AudioNode = saturated;
  for (const [type, hz, db] of [
    ["lowshelf", shelves?.lowHz, shelves?.lowDb],
    ["highshelf", shelves?.highHz, shelves?.highDb],
  ] as const) {
    if (!hz || !db) continue;
    const shelf = keep(ctx.createBiquadFilter());
    shelf.type = type;
    shelf.frequency.value = hz;
    shelf.gain.value = db;
    toned = toned.connect(shelf);
  }

  // Wow and flutter and gain drift: the engine's kernels, as late as the plain delay that stands
  // in while both are off.
  const lead =
    (saturation.enabled ? ENGINE_SHAPER_LATENCY : 0) - SHAPER_LATENCY;
  const kernelSong = (clock: SongClock): SongClock => ({
    at: clock.at,
    frame: clock.frame + lead,
  });
  let wobble: AudioWorkletNode | null = null;
  let wow: AudioNode;
  if (needsWorklet(settings)) {
    const { wowCents, wowHz, flutterCents, flutterHz, drift } = wowFlutter;
    wobble = new AudioWorkletNode(ctx, "master-wobble", {
      outputChannelCount: [2],
      channelCount: 2,
      channelCountMode: "explicit",
      processorOptions: {
        bytes: kernels,
        wow: wowFlutter.enabled
          ? [wowCents, wowHz, flutterCents, flutterHz, drift, WOW_SEED]
          : null,
        drift:
          gainDrift.enabled && gainDrift.depthDb > 0
            ? [gainDrift.depthDb, gainDrift.periodSec, DRIFT_SEED]
            : null,
        rest: WOW_REST,
        song: song && kernelSong(song),
      },
    });
    wow = keep(wobble);
  } else {
    wow = late(WOW_REST);
  }
  toned.connect(wow);

  // Stereo: the two gains and the width as one matrix, the right channel's delay before it.
  const on = stereo.enabled;
  const splitter = keep(ctx.createChannelSplitter(2));
  wow.connect(splitter);
  const right = late(on ? stereo.asymDelaySamples : 0);
  splitter.connect(right, 1);
  const half = on ? stereo.asymDb / 2 : 0;
  const width = on ? stereo.widthPct / 100 : 1;
  const merger = keep(ctx.createChannelMerger(2));
  const { enabled, seed, amountPct } = stereo.consoleTolerance;
  const off = on && enabled ? consoleTolerance(seed, amountPct) : null;
  ([1, -1] as const).forEach((sign, channel) => {
    const own = (1 + width) / 2;
    const other = (1 - width) / 2;
    const sum = gain(1);
    const fromLeft = gain(toGain(half) * (channel === 0 ? own : other));
    const fromRight = gain(toGain(-half) * (channel === 0 ? other : own));
    splitter.connect(fromLeft, 0).connect(sum);
    right.connect(fromRight).connect(sum);
    let end: AudioNode = sum;
    if (off) {
      off.bellsDb.forEach((db, i) => {
        const bell = keep(ctx.createBiquadFilter());
        bell.type = "peaking";
        bell.frequency.value = BELLS_HZ[i] ?? 0;
        bell.Q.value = BELL_Q;
        bell.gain.value = sign * db;
        end = end.connect(bell);
      });
      const corner = ALLPASS_HZ * (1 + (sign * off.cornerShift) / 2);
      const t = (Math.PI * corner) / ctx.sampleRate;
      const c = (t - 1) / (t + 1);
      end = end.connect(keep(ctx.createIIRFilter([c, 1], [1, c])));
    }
    end.connect(merger, 0, channel);
  });

  const output = gain(1);
  merger.connect(output);

  return {
    input,
    output,
    follow: (clock) => {
      wobble?.port.postMessage(kernelSong(clock));
    },
    dispose: () => {
      wobble?.port.postMessage("free");
      nodes.forEach((node) => {
        node.disconnect();
      });
    },
  };
}
