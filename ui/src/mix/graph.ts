/**
 * The mixer's Web Audio graph (SPEC §4.4.2), built on any `BaseAudioContext` so that it plays in
 * an `AudioContext` and renders in an `OfflineAudioContext`:
 *
 *   source → trim → high-pass → low-pass → pan → fader → gate → stem or aux bus → master bus
 *
 * Meters are side taps on a gate and on `master`; whoever plays hangs them there.
 */

import type { HybridBus, Track } from "../../../contracts/src/project";
import { silencedBy } from "../stemPlayer";
import { busWorkletReady, HybridRouting, loadBusWorklet } from "./hybridBus";
import { RAMP_SEC, toGain } from "./params";

export type StripSettings = Pick<
  Track,
  "id" | "kind" | "trimDb" | "faderDb" | "pan" | "hpf" | "lpf" | "mute" | "solo"
>;

export interface Strip {
  /** Where a track's source plays into. */
  input: AudioNode;
  /** The mute/solo gate, after the fader: what a meter reads is what is heard. */
  gate: GainNode;
}

export interface MixGraph {
  strip: (id: string) => Strip;
  /**
   * Brings the graph onto `tracks`, ramping what already sounds so that nothing clicks. `bus` is
   * the project's Hybrid Bus (§4.8.13): `null` is M2's graph, with no latency.
   */
  update: (tracks: StripSettings[], bus?: HybridBus | null) => void;
  master: GainNode;
  /** How far the sound is behind the graph's start: the bus's D, or 0 (§4.4.3, H4). */
  latencySec: () => number;
  /**
   * Where a duck target's control file plays into (§4.8.13, H2): `undefined` until the bus is
   * loaded, and for a track that is not a duck target of it.
   */
  duckControl: (id: string) => AudioParam | undefined;
}

/** Where the filters sit while they are off (§4.4.2). */
const HPF_BYPASS_HZ = 10;
const LPF_BYPASS_HZ = 22_050;
/** Butterworth: Web Audio reads a low- or high-pass `Q` in dB (§4.6). */
const BUTTERWORTH_Q_DB = 20 * Math.log10(Math.SQRT1_2);
export const CROSSFADE_SEC = 0.015;

/** −∞ (`null`) is silence (§4.6). */
export function dbToGain(db: number | null): number {
  return db === null ? 0 : toGain(db);
}

interface Nodes extends Strip {
  trim: GainNode;
  hpf: BiquadFilterNode;
  lpf: BiquadFilterNode;
  pan: StereoPannerNode;
  fader: GainNode;
}

function filter(
  ctx: BaseAudioContext,
  type: "highpass" | "lowpass",
): BiquadFilterNode {
  const node = ctx.createBiquadFilter();
  node.type = type;
  node.Q.value = BUTTERWORTH_Q_DB;
  return node;
}

/** What the user is told when the bus's worklets cannot load: the mix plays on without the bus. */
const BUS_DOWN = "The Hybrid Bus could not start, so the mix plays without it.";

export function buildMixGraph(
  ctx: BaseAudioContext,
  tracks: StripSettings[],
  hybridBus: HybridBus | null = null,
  /** Told, as a sentence for the user (§5.5), when a part of the bus cannot sound. */
  onError: (message: string) => void = () => undefined,
  /** Told when the bus's worklets have loaded and the members exist (not for a reconfigure). */
  onReady: () => void = () => undefined,
): MixGraph {
  const master = ctx.createGain();
  master.connect(ctx.destination);
  const bus = (): GainNode => {
    const node = ctx.createGain();
    node.connect(master);
    return node;
  };
  const buses = { stem: bus(), aux: bus() };
  const strips = new Map<string, Nodes>();
  const hybrid = new HybridRouting(
    ctx,
    master,
    [buses.stem, buses.aux],
    onError,
  );

  const add = (kind: Track["kind"]): Nodes => {
    const nodes: Omit<Nodes, "input"> = {
      trim: ctx.createGain(),
      hpf: filter(ctx, "highpass"),
      lpf: filter(ctx, "lowpass"),
      pan: ctx.createStereoPanner(),
      fader: ctx.createGain(),
      gate: ctx.createGain(),
    };
    const { trim, hpf, lpf, pan, fader, gate } = nodes;
    trim.connect(hpf);
    hpf.connect(lpf);
    lpf.connect(pan);
    pan.connect(fader);
    fader.connect(gate);
    gate.connect(buses[kind]);
    return { ...nodes, input: trim };
  };

  let latest: { tracks: StripSettings[]; bus: HybridBus | null };
  const update = (
    next: StripSettings[],
    wanted: HybridBus | null = null,
  ): void => {
    latest = { tracks: next, bus: wanted };
    // The bus's worklets load first; until they have, the plain buses carry D alone.
    if (wanted && !busWorkletReady(ctx)) {
      loadBusWorklet(ctx).then(
        () => {
          update(latest.tracks, latest.bus);
          onReady();
        },
        (err: unknown) => {
          console.warn("No Hybrid Bus:", err);
          onError(`${BUS_DOWN} ${String(err)}`);
        },
      );
    }
    const names = new Set(next.map((t) => t.id));
    const solos = new Set(next.filter((t) => t.solo).map((t) => t.id));
    const silenced = (track: StripSettings): boolean =>
      silencedBy(track.id, track.mute, solos, names) !== null;
    const key = next.find((t) => t.id === wanted?.keyTrackId);
    hybrid.set(wanted, busWorkletReady(ctx), !key || !silenced(key));
    for (const track of next) {
      let nodes = strips.get(track.id);
      const fresh = !nodes;
      if (!nodes) {
        nodes = add(track.kind);
        strips.set(track.id, nodes);
      }
      // A new strip is set outright: a muted track must not leak its first milliseconds.
      const set = (param: AudioParam, value: number): void => {
        if (fresh) param.value = value;
        else param.setTargetAtTime(value, ctx.currentTime, RAMP_SEC);
      };
      const { hpf, lpf } = track;
      set(nodes.trim.gain, dbToGain(track.trimDb));
      set(nodes.hpf.frequency, hpf.enabled ? hpf.freqHz : HPF_BYPASS_HZ);
      set(nodes.lpf.frequency, lpf.enabled ? lpf.freqHz : LPF_BYPASS_HZ);
      set(nodes.pan.pan, track.pan);
      set(nodes.fader.gain, dbToGain(track.faderDb));
      set(nodes.gate.gain, silenced(track) ? 0 : 1);
      hybrid.route(track.id, nodes.gate, buses[track.kind], fresh);
    }
  };
  update(tracks, hybridBus);

  return {
    master,
    update,
    latencySec: () => hybrid.latencySec(),
    duckControl: (id) => hybrid.duckControl(id),
    strip: (id) => {
      const nodes = strips.get(id);
      if (!nodes) throw new Error(`No channel strip for ${id}.`);
      return nodes;
    },
  };
}

/** One playing source and its own level, so that it can be faded against its successor. */
export interface Voice {
  source: AudioBufferSourceNode;
  level: GainNode;
}

export function startVoice(
  ctx: BaseAudioContext,
  buffer: AudioBuffer,
  to: AudioNode | AudioParam,
  {
    when,
    offset,
    level,
    fade = false,
    loop = false,
    stopAt,
  }: {
    when: number;
    offset: number;
    level: number;
    fade?: boolean;
    /** The buffer is one period of a seam-treated loop (§4.4.4). */
    loop?: boolean;
    /** A layer is cut where the song ends. */
    stopAt?: number;
  },
): Voice {
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.loop = loop;
  const gain = ctx.createGain();
  source.connect(gain);
  // An AudioParam is what a control file plays into (§4.8.13, H2).
  // `connect` is overloaded, one signature per kind: a union argument needs the two calls.
  if ("setValueAtTime" in to) gain.connect(to);
  else gain.connect(to);
  if (fade) {
    gain.gain.value = 0;
    gain.gain.setValueAtTime(0, when);
    gain.gain.linearRampToValueAtTime(level, when + CROSSFADE_SEC);
  } else {
    gain.gain.value = level;
  }
  source.start(when, offset);
  if (stopAt !== undefined) source.stop(stopAt);
  return { source, level: gain };
}

/**
 * Fades a voice out from `when` and stops it. Linear against the successor's linear fade in: the
 * two files are the same music, so their amplitudes add.
 */
export function fadeOutVoice({ source, level }: Voice, when: number): void {
  const now = level.gain.value;
  level.gain.cancelScheduledValues(when);
  level.gain.setValueAtTime(now, when);
  level.gain.linearRampToValueAtTime(0, when + CROSSFADE_SEC);
  source.stop(when + CROSSFADE_SEC);
}
