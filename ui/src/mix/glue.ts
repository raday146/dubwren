/**
 * The glue compressor's node in the live graph (SPEC §4.8.13): the `dsp-kernels` WASM in the
 * `bus-glue` worklet (bus.worklet.js), the twin of the engine's `hybrid_bus.glue`. It sits on the
 * bus sum, adds no latency, and is exact bypass at a `mix` of 0 (disabled, or `mixPct` 0).
 */
import type { HybridBus } from "../../../contracts/src/project";
import { ramp } from "./params";

export type GlueSettings = HybridBus["glue"];

/** What the user is told when the kernel cannot run: the mix plays on, but without the glue. */
export const GLUE_DOWN =
  "The Hybrid Bus could not start its glue compressor, so the mix plays without it.";

const KNOBS = [
  "thresholdDb",
  "ratio",
  "kneeDb",
  "attackMs",
  "releaseMs",
  "makeupDb",
] as const;

export class Glue {
  readonly node: AudioWorkletNode;
  private fresh = true;

  /** `kernels`: the bytes of `dsp_kernels.wasm`. The bus worklet must be loaded into `ctx`. */
  constructor(
    private readonly ctx: BaseAudioContext,
    kernels: Uint8Array,
    onError: (message: string) => void = () => undefined,
  ) {
    this.node = new AudioWorkletNode(ctx, "bus-glue", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      channelCountMode: "explicit",
      processorOptions: { bytes: kernels },
    });
    this.node.port.onmessage = ({ data }: MessageEvent<{ error?: string }>) => {
      if (!data.error) return;
      console.warn("The glue kernel did not load:", data.error);
      onError(`${GLUE_DOWN} ${data.error}`);
    };
  }

  /** Brings the compressor onto `glue`; with the bus off, or `glue` off, it passes the sum on. */
  apply(glue: GlueSettings, busOn: boolean): void {
    const wet = busOn && glue.enabled ? glue.mixPct / 100 : 0;
    this.set("mix", wet);
    for (const knob of KNOBS) this.set(knob, glue[knob]);
    this.fresh = false;
  }

  private set(name: string, value: number): void {
    const param = this.node.parameters.get(name);
    if (!param) throw new Error(`The glue worklet has no "${name}" parameter.`);
    ramp(this.ctx, param, value, this.fresh);
  }
}
