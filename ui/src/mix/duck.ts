/**
 * The duck of a duck target in the live graph (SPEC §4.8.13, H1, H2), the twin of the engine's
 * `hybrid_bus._duck`: the subtractive split `y = x − c(t)·LP(x)`, where LP is a Linkwitz-Riley
 * 4th-order low-pass (two cascaded Butterworth biquads) and `c(t) = 1 − g(t)` is the control
 * file, played into `control` by an `AudioBufferSourceNode` (H2).
 *
 *   from ─────────────────────────────────────────────────────────────┐
 *     └→ LP → LP → level (gain 0 + control) → sign (−1, or 0 when off) ─┴→ to
 *
 * With the duck off, `sign` is 0 and the wet path adds exactly 0, so `y = x`. With `c = 0` the same.
 */

import { ramp } from "./params";

/** Each LR4 section: the second-order Butterworth. Web Audio reads a low-pass `Q` in dB (§4.6). */
const BUTTERWORTH_Q_DB = 20 * Math.log10(Math.SQRT1_2);
const SMOOTH_SEC = 0.01;

export interface DuckSettings {
  /** The duck is in the sound: bus and duck on, a duck target, and a key track that is heard. */
  active: boolean;
  crossoverHz: number;
}

export class DuckChain {
  /** The control file plays into this: `c(t)` is added to a gain of 0. */
  readonly control: AudioParam;
  private readonly lows: [BiquadFilterNode, BiquadFilterNode];
  private readonly sign: GainNode;

  constructor(
    private readonly ctx: BaseAudioContext,
    from: AudioNode,
    to: AudioNode,
  ) {
    const lowpass = (): BiquadFilterNode => {
      const node = ctx.createBiquadFilter();
      node.type = "lowpass";
      node.Q.value = BUTTERWORTH_Q_DB;
      return node;
    };
    const [first, second] = (this.lows = [lowpass(), lowpass()]);
    const level = ctx.createGain();
    level.gain.value = 0;
    this.control = level.gain;
    this.sign = ctx.createGain();
    this.sign.gain.value = 0;
    from.connect(first);
    first.connect(second);
    second.connect(level);
    level.connect(this.sign);
    this.sign.connect(to);
  }

  apply({ active, crossoverHz }: DuckSettings, fresh: boolean): void {
    const { ctx } = this;
    for (const low of this.lows) {
      if (fresh) low.frequency.value = crossoverHz;
      else
        low.frequency.setTargetAtTime(crossoverHz, ctx.currentTime, SMOOTH_SEC);
    }
    const value = active ? -1 : 0;
    ramp(ctx, this.sign.gain, value, fresh);
  }
}
