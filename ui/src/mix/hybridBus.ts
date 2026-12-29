/**
 * The Hybrid Bus in the live graph (SPEC §4.8.13, ADR-0020), the twin of the engine's
 * `hybrid_bus.py`. Where `buildMixGraph` has a project with a bus, a member's gate goes
 *
 *   gate → bandwidth → tone → gain → duck slot → sat slot ─┐
 *                                                          ├→ room slot → glue slot → master
 *   stem bus, aux bus → D delay ───────────────────────────┘ (non-members: straight to master)
 *
 * Every path into master carries exactly D base-rate samples (H4), whatever is switched on, so
 * toggling the bus or a module never moves anything. A module that is off is not in the sound at
 * all: its wet path has gain 0 and the dry path 1, so a bypass is exact (H5). A project without a
 * bus (`null`) builds none of this and has no D.
 */
import type { BusInsert, HybridBus } from "../../../contracts/src/project";
import fir from "../../../contracts/dsp/os4x_fir.json";
import kernels from "virtual:dsp-kernels";
import busWorklet from "./bus.worklet.js?url";
import { DuckChain } from "./duck";
import { Glue, GLUE_DOWN } from "./glue";
import { ramp, toGain } from "./params";
import { Room } from "./room";

const [FIR_1 = [], FIR_2 = []] = fir.stages.map((stage) => stage.taps);

/**
 * D, in base-rate samples: the delay of the sat slot's up and down filters (each stage's centre
 * tap, at its own rate). The engine derives it the same way.
 */
export const BUS_LATENCY_D: number =
  (2 * ((FIR_1.length - 1) / 2) + (FIR_2.length - 1) / 2) / 2;

const loading = new WeakMap<BaseAudioContext, Promise<void>>();
const loaded = new WeakSet<BaseAudioContext>();

/** Loads the bus processors into `ctx`, once; a failure is forgotten, so that a retry loads. */
export function loadBusWorklet(ctx: BaseAudioContext): Promise<void> {
  let promise = loading.get(ctx);
  if (!promise) {
    promise = ctx.audioWorklet.addModule(busWorklet).then(
      () => {
        loaded.add(ctx);
      },
      (err: unknown) => {
        loading.delete(ctx);
        throw err;
      },
    );
    loading.set(ctx, promise);
  }
  return promise;
}

export function busWorkletReady(ctx: BaseAudioContext): boolean {
  return loaded.has(ctx);
}

const SMOOTH_SEC = 0.01;
/** The native nodes' Qs (§4.6 linear 0.7071; §4.7.6 for the 4th-order Butterworth sections). */
const Q12 = [0.7071];
const Q24 = [0.5412, 1.3066];
const TONE_LOW_HZ = 150;
const TONE_HIGH_HZ = 5000;

/** Web Audio reads a low- or high-pass `Q` in dB (§4.6). */
const toDb = (linear: number): number => 20 * Math.log10(linear);

function glide(
  ctx: BaseAudioContext,
  param: AudioParam,
  value: number,
  fresh: boolean,
): void {
  if (fresh) param.value = value;
  else param.setTargetAtTime(value, ctx.currentTime, SMOOTH_SEC);
}

function biquad(
  ctx: BaseAudioContext,
  type: BiquadFilterType,
  hz: number,
  q = 1,
): BiquadFilterNode {
  const node = ctx.createBiquadFilter();
  node.type = type;
  node.frequency.value = hz;
  node.Q.value = toDb(q);
  return node;
}

/**
 * `from` to `to` by its own path (the dry one) or through one of the `wet` chains: the one chosen
 * has gain 1, the others 0. A change crossfades over `RAMP_SEC` and ends exactly on 1 and 0.
 */
function branches(
  ctx: BaseAudioContext,
  from: AudioNode,
  to: AudioNode,
  wet: AudioNode[][],
): (chosen: number | null, fresh: boolean) => void {
  const gain = (): GainNode => {
    const node = ctx.createGain();
    node.connect(to);
    return node;
  };
  const dry = gain();
  from.connect(dry);
  const wets = wet.map((chain) => {
    const out = gain();
    const first = chain[0];
    if (!first) throw new Error("A wet path needs a node.");
    from.connect(first);
    chain.reduce((a, b) => {
      a.connect(b);
      return b;
    });
    chain[chain.length - 1]?.connect(out);
    return out;
  });
  let current: number | null | undefined;
  return (chosen, fresh) => {
    if (chosen === current) return;
    current = chosen;
    ramp(ctx, dry.gain, chosen === null ? 1 : 0, fresh);
    wets.forEach((g, i) => {
      ramp(ctx, g.gain, chosen === i ? 1 : 0, fresh);
    });
  };
}

function workletNode(
  ctx: BaseAudioContext,
  name: string,
  options: Record<string, unknown>,
): AudioWorkletNode {
  return new AudioWorkletNode(ctx, name, {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [2],
    channelCount: 2,
    channelCountMode: "explicit",
    processorOptions: options,
  });
}

/** One member's route to the bus sum. */
class Member {
  readonly input: GainNode;
  /** The sum of the dry path and the duck's wet path (`duck.ts`); a pass-through for a non-target. */
  readonly duck: GainNode;
  private readonly bandwidth: (chosen: number | null, fresh: boolean) => void;
  private readonly bandwidthFilters: BiquadFilterNode[][];
  private readonly tone: (chosen: number | null, fresh: boolean) => void;
  private readonly shelves: [BiquadFilterNode, BiquadFilterNode];
  private readonly gain: GainNode;
  /** The sat slot: where the room's send is taken. */
  readonly sat: AudioWorkletNode;
  /** Built when the member is first a duck target, and kept. */
  private duckChain: DuckChain | null = null;

  constructor(
    private readonly ctx: BaseAudioContext,
    output: AudioNode,
  ) {
    this.input = ctx.createGain();
    this.bandwidthFilters = [Q12, Q24].map((qs) =>
      qs.map((q) => biquad(ctx, "lowpass", 20_000, q)),
    );
    const afterBandwidth = ctx.createGain();
    this.bandwidth = branches(
      ctx,
      this.input,
      afterBandwidth,
      this.bandwidthFilters,
    );
    this.shelves = [
      biquad(ctx, "lowshelf", TONE_LOW_HZ),
      biquad(ctx, "highshelf", TONE_HIGH_HZ),
    ];
    const afterTone = ctx.createGain();
    this.tone = branches(ctx, afterBandwidth, afterTone, [this.shelves]);
    this.gain = ctx.createGain();
    afterTone.connect(this.gain);
    this.duck = ctx.createGain();
    this.gain.connect(this.duck);
    this.sat = workletNode(ctx, "bus-sat", {
      frames: BUS_LATENCY_D,
      taps: [FIR_1, FIR_2],
    });
    this.duck.connect(this.sat);
    this.sat.connect(output);
  }

  /** Where the duck's control file plays in, once this member is a duck target. */
  get duckControl(): AudioParam | undefined {
    return this.duckChain?.control;
  }

  /**
   * The duck (§4.8.13): in the sound when the bus and its duck are on, this is a target, and the
   * key track is heard (`keyed`, §4.8.14).
   */
  applyDuck(
    bus: HybridBus | null,
    id: string,
    keyed: boolean,
    fresh: boolean,
  ): void {
    const target = bus?.duckTargetIds.includes(id) === true;
    if (target && !this.duckChain) {
      this.duckChain = new DuckChain(this.ctx, this.gain, this.duck);
      fresh = true;
    }
    this.duckChain?.apply(
      {
        active: target && bus.enabled && bus.duck.enabled && keyed,
        crossoverHz: bus?.duck.crossoverHz ?? 150,
      },
      fresh,
    );
  }

  /** Brings the member's modules onto `insert`; with the bus off, all of them are bypassed. */
  apply(insert: BusInsert | undefined, busOn: boolean, fresh: boolean): void {
    const { ctx } = this;
    const bw = busOn ? insert?.bandwidth : undefined;
    if (bw?.freqHz != null) {
      for (const filter of this.bandwidthFilters.flat()) {
        glide(ctx, filter.frequency, bw.freqHz, fresh);
      }
    }
    const chosen = bw?.enabled && bw.freqHz !== null ? bw.slope : null;
    this.bandwidth(chosen === null ? null : chosen === 24 ? 1 : 0, fresh);

    const tone = busOn ? insert?.tone : undefined;
    if (tone) {
      glide(ctx, this.shelves[0].gain, tone.lowGainDb, fresh);
      glide(ctx, this.shelves[1].gain, tone.highGainDb, fresh);
    }
    this.tone(tone?.enabled ? 0 : null, fresh);

    const db = busOn ? (insert?.autoGainDb ?? 0) + (insert?.balanceDb ?? 0) : 0;
    ramp(ctx, this.gain.gain, toGain(db), fresh);

    const sat = busOn ? insert?.sat : undefined;
    const params = this.sat.parameters;
    ramp(
      ctx,
      params.get("mix") as AudioParam,
      sat?.enabled ? sat.mixPct / 100 : 0,
      fresh,
    );
    if (sat) {
      ramp(ctx, params.get("driveDb") as AudioParam, sat.driveDb, fresh);
    }
  }
}

/** The slots of the bus that later modules fill; each is a pass-through until then. */
export interface BusSlots {
  /** Per member, before its sat slot. */
  duck: (id: string) => GainNode | undefined;
  /** The bus sum plus the room's return. */
  room: GainNode;
  /** The compressor on the bus sum. */
  glue: GainNode;
}

/**
 * The bus's part of a mix graph. Nothing is built, and nothing changes in the graph, until a
 * bus is set; setting `null` takes it all out of the sound again.
 */
export class HybridRouting {
  /** The bus the members follow: only once the worklets are there. */
  private bus: HybridBus | null = null;
  /** There is a bus, loaded or not: D is in every path from then on. */
  private wanted = false;
  /** The key track's gate is open: a loop that is not heard does not duck (§4.8.14). */
  private keyed = true;
  /** Where the plain buses feed now. */
  private dest: AudioNode;
  private delay: AudioWorkletNode | null = null;
  private interim: DelayNode | null = null;
  private tail: { sum: GainNode; room: GainNode; glue: GainNode } | null = null;
  private roomModule: Room | null = null;
  /** The compressor between `room` and `glue`; none when the kernels' WASM is not built. */
  private compressor: Glue | null = null;
  private readonly members = new Map<string, Member>();
  /** What each gate feeds now: its own bus, or its member route. */
  private readonly routed = new Map<string, boolean>();

  constructor(
    private readonly ctx: BaseAudioContext,
    private readonly master: AudioNode,
    /** The M2 buses (stem, aux), which feed `master` when there is no bus. */
    private readonly plain: GainNode[],
    /** Told when the glue's kernel cannot load: the bus must not play on without it unseen. */
    private readonly onError: (message: string) => void = () => undefined,
  ) {
    this.dest = master;
  }

  /** What the playhead is behind the graph (§4.4.3). */
  latencySec(): number {
    return this.wanted ? BUS_LATENCY_D / this.ctx.sampleRate : 0;
  }

  get slots(): BusSlots | null {
    const { tail } = this;
    return tail
      ? {
          duck: (id) => this.members.get(id)?.duck,
          room: tail.room,
          glue: tail.glue,
        }
      : null;
  }

  /**
   * The bus the graph now follows. Until `ready` (`busWorkletReady`) the plain buses already
   * carry D, on a native delay, so that loading the worklets moves nothing (H4); the members
   * join once it is there.
   */
  set(wanted: HybridBus | null, ready: boolean, keyed: boolean): void {
    const wasActive = this.bus !== null;
    this.keyed = keyed;
    this.wanted = wanted !== null;
    this.bus = ready ? wanted : null;
    const dest = !wanted
      ? this.master
      : ready
        ? this.delayNode()
        : this.interimNode();
    if (dest !== this.dest) {
      for (const node of this.plain) {
        node.disconnect(this.dest);
        node.connect(dest);
      }
      this.dest = dest;
    }
    this.roomOf()?.apply(this.bus);
    if ((this.bus !== null) !== wasActive) {
      const { glue } = this.tails();
      if (this.bus) glue.connect(this.master);
      else glue.disconnect(this.master);
    }
    if (this.bus) this.compressor?.apply(this.bus.glue, this.bus.enabled);
  }

  /**
   * D on a `DelayNode`, for the moment the worklet is not there yet. Its fractional delay time
   * may be off by a sample, which nobody hears for those milliseconds; swapping to the worklet's
   * exact delay drops the D samples then in flight.
   */
  private interimNode(): DelayNode {
    if (!this.interim) {
      this.interim = this.ctx.createDelay(1);
      this.interim.delayTime.value = BUS_LATENCY_D / this.ctx.sampleRate;
      this.interim.connect(this.master);
    }
    return this.interim;
  }

  private delayNode(): AudioWorkletNode {
    if (!this.delay) {
      this.delay = workletNode(this.ctx, "bus-delay", {
        frames: BUS_LATENCY_D,
      });
      this.delay.connect(this.master);
    }
    return this.delay;
  }

  /** The room, built when a bus first has one. */
  private roomOf(): Room | null {
    if (!this.roomModule && this.bus) {
      this.roomModule = new Room(this.ctx, this.tails().room);
    }
    return this.roomModule;
  }

  private tails(): { sum: GainNode; room: GainNode; glue: GainNode } {
    if (!this.tail) {
      const [sum, room, glue] = [0, 1, 2].map(() => this.ctx.createGain());
      if (!sum || !room || !glue) throw new Error("unreachable");
      sum.connect(room);
      if (kernels) {
        this.compressor = new Glue(this.ctx, kernels, this.onError);
        room.connect(this.compressor.node);
        this.compressor.node.connect(glue);
      } else {
        room.connect(glue);
        this.onError(`${GLUE_DOWN} Its WebAssembly is not built.`);
      }
      this.tail = { sum, room, glue };
    }
    return this.tail;
  }

  /**
   * Puts a strip's gate on its route: into the bus when it is a member, onto its own bus when it
   * is not. `own` is the bus the gate was connected to.
   */
  route(id: string, gate: AudioNode, own: AudioNode, fresh: boolean): void {
    const bus = this.bus;
    const member = bus?.members.includes(id) === true;
    const created = member && !this.members.has(id);
    if (created) {
      const made = new Member(this.ctx, this.tails().sum);
      this.members.set(id, made);
      this.roomOf()?.attach(id, made.sat);
    }
    if ((this.routed.get(id) ?? false) !== member) {
      const chain = this.members.get(id);
      if (member && chain) {
        gate.disconnect(own);
        gate.connect(chain.input);
      } else if (this.routed.get(id) && chain) {
        gate.disconnect(chain.input);
        gate.connect(own);
      }
      this.routed.set(id, member);
    }
    this.members
      .get(id)
      ?.apply(bus?.inserts[id], bus?.enabled === true, fresh || created);
    this.members.get(id)?.applyDuck(bus, id, this.keyed, fresh || created);
    if (created) this.roomOf()?.apply(bus);
  }

  /** Where a duck target's control file plays into. */
  duckControl(id: string): AudioParam | undefined {
    return this.members.get(id)?.duckControl;
  }
}
