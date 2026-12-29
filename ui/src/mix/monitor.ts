/**
 * The monitor section (SPEC §4.7.6): the very end of the live graph, between the master bus and
 * the speakers. It is listening only. It is not in the `ProjectDocument` and not in
 * `buildMixGraph`, so no render or export can hear it.
 *
 *   input ─┬─────────────────────────────────────────────────────→ Stereo ─┐
 *          └→ L/R → M = (L + R) / 2 ─┬──────────────────────────→ Mono ───┤→ output
 *                │                   └→ HP 100 Hz → LP 4/8 kHz → Small ───┤
 *                └→ S = (L − R) / 2 ────────────────────────────→ Side ───┘
 *
 * All four paths always run, so a filter has settled when its path is chosen. Choosing one
 * crossfades the path gains over 20 ms.
 */

import { ramp } from "./params";

export type MonitorMode = "stereo" | "mono" | "small" | "side";

export const MONITOR_MODES: readonly MonitorMode[] = [
  "stereo",
  "mono",
  "small",
  "side",
];

export interface MonitorSetting {
  mode: MonitorMode;
  /** Where Small Speaker's low-pass sits. */
  smallHz: 4000 | 8000;
  /** Side-Only's optional +6 dB, the one level change a mode makes (§4.7.6). */
  sideBoost: boolean;
}

export const DEFAULT_MONITOR: MonitorSetting = {
  mode: "stereo",
  smallHz: 4000,
  sideBoost: false,
};

export interface Monitor {
  /** Crossfades onto `setting` over 20 ms, from `RAMP_LEAD_SEC` after the call. */
  set: (setting: MonitorSetting) => void;
}

export const MONITOR_FADE_SEC = 0.02;
const HP_HZ = 100;
/**
 * Butterworth Q (linear) of each section: a 2nd-order low-pass takes one, and the 4th-order
 * high-pass (24 dB/oct) two. Web Audio reads a low- or high-pass `Q` in dB (§4.6).
 */
const LP_Q = Math.SQRT1_2;
const HP_QS = [
  1 / (2 * Math.cos(Math.PI / 8)),
  1 / (2 * Math.cos((3 * Math.PI) / 8)),
];
const toDb = (linear: number): number => 20 * Math.log10(linear);
const SIDE_BOOST = 10 ** (6 / 20);

function biquad(
  ctx: BaseAudioContext,
  type: "highpass" | "lowpass",
  hz: number,
  q: number,
): BiquadFilterNode {
  const node = ctx.createBiquadFilter();
  node.type = type;
  node.frequency.value = hz;
  node.Q.value = toDb(q);
  return node;
}

export function buildMonitor(
  ctx: BaseAudioContext,
  input: AudioNode,
  output: AudioNode,
  initial: MonitorSetting = DEFAULT_MONITOR,
): Monitor {
  const out = ctx.createGain();
  out.channelCount = 2;
  out.channelCountMode = "explicit";
  out.connect(output);

  const path = (from: AudioNode): GainNode => {
    const gain = ctx.createGain();
    gain.gain.value = 0;
    from.connect(gain);
    gain.connect(out);
    return gain;
  };

  const split = ctx.createChannelSplitter(2);
  input.connect(split);
  const halfLeft = ctx.createGain();
  const halfRight = ctx.createGain();
  const minusHalfRight = ctx.createGain();
  halfLeft.gain.value = halfRight.gain.value = 0.5;
  minusHalfRight.gain.value = -0.5;
  split.connect(halfLeft, 0);
  split.connect(halfRight, 1);
  split.connect(minusHalfRight, 1);
  const mid = ctx.createGain();
  halfLeft.connect(mid);
  halfRight.connect(mid);
  const side = ctx.createGain();
  halfLeft.connect(side);
  minusHalfRight.connect(side);

  const lowpass = biquad(ctx, "lowpass", initial.smallHz, LP_Q);
  const small = HP_QS.reduce<AudioNode>((from, q) => {
    const filter = biquad(ctx, "highpass", HP_HZ, q);
    from.connect(filter);
    return filter;
  }, mid);
  small.connect(lowpass);

  const gains: Record<MonitorMode, GainNode> = {
    stereo: path(input),
    mono: path(mid),
    small: path(lowpass),
    side: path(side),
  };

  const apply = (setting: MonitorSetting, fresh: boolean): void => {
    for (const mode of MONITOR_MODES) {
      const on = mode === setting.mode;
      const target = on
        ? mode === "side" && setting.sideBoost
          ? SIDE_BOOST
          : 1
        : 0;
      // It ends exactly on its target: an off path is silent, not nearly so.
      ramp(ctx, gains[mode].gain, target, fresh, MONITOR_FADE_SEC);
    }
    ramp(ctx, lowpass.frequency, setting.smallHz, fresh, MONITOR_FADE_SEC);
  };
  apply(initial, true);

  return {
    set: (setting) => {
      apply(setting, false);
    },
  };
}
