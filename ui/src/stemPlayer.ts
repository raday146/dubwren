/**
 * Stem playback (ADR 0008, SPEC §4.4.3): one transport on one 44.1 kHz `AudioContext`, every
 * stem an `AudioBuffer` started at a shared `when`. On its own each stem goes through a gate of
 * this player (the Split screen). Given a mixer, the stems play into its channel strips instead,
 * the mixer owns the gates, and a stem's file can change under a running transport.
 */

import meterWorklet from "./meter.worklet.js?url";
import { BufferCache, type Loader } from "./mix/bufferCache";
import { fadeOutVoice, startVoice, type Strip, type Voice } from "./mix/graph";
import { startRule, type Placement } from "./mix/placement";
import { SAMPLE_RATE } from "./mix/rules";

export interface PlayableStem {
  name: string;
  url: string;
  muted: boolean;
  /** Mixer only: the linear level of the stem's own source (the A/B match). */
  level?: number;
  /**
   * An aux layer's place on the timeline (§4.4.4). Stems have none. The Split screen plays the
   * drum loop with it, without a mixer.
   */
  place?: Placement & { songSec: number };
  /**
   * A duck control file (§4.8.13 step 6): not sound, but the curve that plays into the control
   * param of this duck target. It carries the key track's `place`, so it starts, loops and laps
   * exactly as the key track does.
   */
  duckTarget?: string;
}

/** The channel strips a mixer offers, built on the player's context. */
export interface Rack {
  strip: (name: string) => Strip;
  /** Other points to meter, by name. */
  buses: [string, AudioNode][];
  /** How far the sound is behind the graph's start: a Hybrid Bus's D (§4.4.3). */
  latencySec?: () => number;
  /** Where a duck target's control file plays into; `undefined` until its bus has loaded. */
  duckControl?: (id: string) => AudioParam | undefined;
  /** The stems play `songSec` at the clock's `at`: told at every start, and when a loop changes. */
  moved?: (at: number, songSec: number) => void;
}

export interface MixerOptions {
  /**
   * `onBusReady` is for the rack to call when a Hybrid Bus's worklet has loaded and its members
   * exist: the duck control files then start at the current position (§4.8.13 step 6).
   */
  rack: (ctx: AudioContext, onBusReady: () => void) => Rack;
  load?: Loader;
  /** Told how many bytes of decoded audio are held, whenever that changes. */
  onBytes?: (bytes: number) => void;
}

export type TransportState = "stopped" | "playing" | "paused";

/** Start a little in the future so every source in a group begins on the same sample. */
const START_DELAY_SEC = 0.05;
/** `setTargetAtTime` time constant for mute/solo (SPEC §4.4.3). */
const GATE_RAMP_SEC = 0.01;
/** How often a looping range checks whether its layers' next lap is near, and how far ahead of it
 * they are scheduled. */
const LAP_POLL_MS = 100;
const LAP_LOOKAHEAD_SEC = 0.25;

interface Sounding {
  voice: Voice;
  url: string;
  level: number;
  place: string;
  /** Where a layer's voice is cut: the song's end (§4.6). */
  stopAt?: number;
}

/** What makes a voice start in a different place or way: a change restarts it. */
function placeKey({ place }: PlayableStem): string {
  return JSON.stringify(place ?? null);
}

/** What a stem's meter reads, as linear amplitude (1 is 0 dBFS). */
export interface Level {
  peak: number;
  rms: number;
  /** Of left and right, −1..1 (§4.7.6); 0 for silence. */
  correlation?: number;
}
/** `null` while the stems play but this one has no meter to read them with. */
export type LevelWatcher = (level: Level | null) => void;
const SILENCE: Level = { peak: 0, rms: 0 };

/** The part of the song that plays over and over (§4.4.7), in seconds. */
export interface LoopRange {
  startSec: number;
  endSec: number;
}

/** Told the position in seconds into the stems; 0 is the start. */
export type Watcher = (seconds: number) => void;

function fileKey(stems: PlayableStem[]): string {
  // A moved layer is a new start; mutes are not part of it.
  return JSON.stringify(stems.map((s) => [s.name, s.url, s.place ?? null]));
}

/**
 * Why a stem is not heard, or `null` when it is (§4.4.3): if any stem is soloed, only soloed
 * stems sound, muted or not; otherwise mute decides. The gates and the rows both ask here.
 */
export function silencedBy(
  name: string,
  muted: boolean,
  solos: ReadonlySet<string>,
  names: { has(name: string): boolean },
): "mute" | "solo" | null {
  // A solo on a stem that is no longer in the list must not silence the others.
  const soloing = [...solos].some((s) => names.has(s));
  if (soloing) return solos.has(name) ? null : "solo";
  return muted ? "mute" : null;
}

export class StemPlayer {
  private ctx: AudioContext | null = null;
  private readonly gains = new Map<string, GainNode>();
  private readonly mutes = new Set<string>();
  private readonly solos = new Set<string>();
  private names = new Set<string>();
  /** The files of the latest `play`. */
  private files = "";
  /** What sounds, each with its file. */
  private sources = new Map<AudioBufferSourceNode, string>();
  private state: TransportState = "stopped";
  /** Seconds into the stems where the current (or next) run begins. */
  private position = 0;
  /** `ctx` time at which the sounding sources started from `position`. */
  private startedAt: number | null = null;
  /** Bumped by every transport command, so a slow load cannot start after a later one. */
  private request = 0;
  private readonly watchers = new Set<Watcher>();
  private frame = 0;
  /** Mixer only: the range every source loops over, if any. */
  private loop: LoopRange | null = null;
  /** The nodes a meter can hang off: each stem's gate, and the mixer's buses. */
  private readonly taps = new Map<string, AudioNode>();
  private rack: Rack | null = null;
  /** The decoded audio: this player's own, or the one its project's screens share. */
  private readonly cache: BufferCache;
  /** Mixer only: what each stem sounds, and what it should. */
  private readonly voices = new Map<string, Sounding>();
  private wanted: PlayableStem[] = [];
  /** What still sounds until its stop, with its file: that buffer must not be written again yet. */
  private readonly fading = new Map<AudioBufferSourceNode, string>();
  /** One per stem: its row. */
  private readonly meters = new Map<string, LevelWatcher>();
  /** Whether the meter worklet is loading, or loaded, into `ctx`. */
  private metering: Promise<boolean> | null = null;
  /** Stems whose gate has a meter. */
  private readonly tapped = new Set<string>();

  constructor(
    private readonly onChange: (state: TransportState) => void,
    private readonly mixer?: MixerOptions,
    private readonly shared?: BufferCache,
  ) {
    this.cache = shared ?? new BufferCache(undefined, { load: mixer?.load });
    if (mixer?.onBytes) this.cache.onSize = mixer.onBytes;
  }

  private context(): AudioContext {
    if (this.ctx) return this.ctx;
    const ctx = new AudioContext({
      sampleRate: SAMPLE_RATE,
      latencyHint: "playback",
    });
    this.ctx = ctx;
    if (this.mixer) {
      this.rack = this.mixer.rack(ctx, () => {
        // The control stems were left out while their param was `undefined`: retry them now.
        void this.update(this.wanted);
      });
      this.rack.buses.forEach(([name, node]) => this.taps.set(name, node));
      this.mixer.onBytes?.(this.cache.bytes);
    }
    return ctx;
  }

  get playing(): boolean {
    return this.state === "playing";
  }

  /** The mixer's strips, building them if this is the first use. */
  connect(): Rack | null {
    this.context();
    return this.rack;
  }

  private level(name: string): number {
    return silencedBy(name, this.mutes.has(name), this.solos, this.names)
      ? 0
      : 1;
  }

  private applyLevels(): void {
    // A mixer's gates are its own; `gains` stays empty then.
    this.gains.forEach((gain, name) => {
      gain.gain.setTargetAtTime(
        this.level(name),
        this.context().currentTime,
        GATE_RAMP_SEC,
      );
    });
  }

  /** A failed load is forgotten, so a later `play` tries again. */
  private loadMeter(ctx: AudioContext): Promise<boolean> {
    this.metering ??= ctx.audioWorklet.addModule(meterWorklet).then(
      () => true,
      (err: unknown) => {
        console.warn("No level meters:", err);
        this.metering = null;
        return false;
      },
    );
    return this.metering;
  }

  /** A meter is an extra: the stems do not wait for its worklet, and play without it. */
  private async addMeters(ctx: AudioContext): Promise<void> {
    if (!(await this.loadMeter(ctx)) || ctx !== this.ctx) return;
    this.taps.forEach((node, name) => {
      if (!this.tapped.has(name)) this.tap(ctx, name, node);
    });
  }

  /** Hangs a meter off a stem's gate (§4.4.2), so it reads what is heard. */
  private tap(ctx: AudioContext, name: string, gate: AudioNode): void {
    try {
      const meter = new AudioWorkletNode(ctx, "meter");
      meter.port.onmessage = (event: MessageEvent<Level>) => {
        // A post may still be in flight when the transport halts.
        if (this.state === "playing") this.meters.get(name)?.(event.data);
      };
      gate.connect(meter);
      // Its output is silent; the connection is what makes the graph run it.
      meter.connect(ctx.destination);
      meter.onprocessorerror = () => {
        console.warn(`The level meter for ${name} stopped.`);
        this.tapped.delete(name);
        if (this.state === "playing") this.meters.get(name)?.(null);
      };
      this.tapped.add(name);
    } catch (err) {
      console.warn(`No level meter for ${name}:`, err);
    }
  }

  private gainFor(name: string): GainNode {
    let gain = this.gains.get(name);
    if (!gain) {
      const ctx = this.context();
      gain = ctx.createGain();
      // No ramp on a new gate: a muted stem must not leak its first milliseconds.
      gain.gain.value = this.level(name);
      gain.connect(ctx.destination);
      this.gains.set(name, gain);
      this.taps.set(name, gain);
    }
    return gain;
  }

  private setState(state: TransportState): void {
    this.state = state;
    this.onChange(state);
    this.tick();
    this.meters.forEach((watcher, name) => {
      if (state !== "playing") watcher(SILENCE);
      // Sound without a meter is not silence.
      else if (!this.tapped.has(name)) watcher(null);
    });
  }

  private positionAt(time: number): number {
    if (this.startedAt === null) return this.position;
    const at = this.position + Math.max(0, time - this.startedAt);
    const loop = this.loop;
    // A looping source plays on to the end of the range, then laps it.
    if (!loop || at < loop.endSec) return at;
    const length = loop.endSec - loop.startSec;
    return loop.startSec + ((at - loop.startSec) % length);
  }

  /** Layers keep to their own timeline and loops: a section's range is not theirs. */
  private readonly layerSources = new WeakSet<AudioBufferSourceNode>();
  /** The decoded file of each layer, by url, for starting it again at a lap. */
  private readonly layerBuffers = new Map<string, AudioBuffer>();
  // ponytail: a range shorter than the poll interval (0.1 s) can miss laps; shorter than a bar
  // never happens with sections. A worklet clock would be exact if it ever matters.
  private lapTimer: ReturnType<typeof setInterval> | null = null;
  /** The clock time of the lap the layers were last scheduled for, and how to take it back. */
  private lapped = -Infinity;
  private unlap: (() => void) | null = null;

  private applyLoop(source: AudioBufferSourceNode): void {
    if (this.layerSources.has(source)) return;
    const loop = this.loop;
    source.loop = loop !== null;
    if (loop) {
      source.loopStart = loop.startSec;
      source.loopEnd = loop.endSec;
    }
  }

  /**
   * Mixer only: plays `range` over and over (every source loops it, sample-accurately), or with
   * `null` plays on from where it is. Starting the range is the caller's seek.
   */
  setLoop(range: LoopRange | null): void {
    this.cancelLap();
    if (this.startedAt !== null && this.ctx) {
      // Counted from here on, so the position does not jump when the loop comes or goes.
      // A start that is still ahead stays where it is.
      const time = Math.max(this.ctx.currentTime, this.startedAt);
      this.position = this.positionAt(time);
      this.startedAt = time;
      this.rack?.moved?.(time, this.position);
    }
    this.loop = range;
    this.sources.forEach((_, source) => {
      this.applyLoop(source);
    });
    this.syncLapTimer();
  }

  /** Runs while a range plays, to start the layers again at each lap. */
  private syncLapTimer(): void {
    const wanted = this.loop !== null && this.startedAt !== null;
    if (wanted && this.lapTimer === null) {
      this.lapTimer = setInterval(this.pollLap, LAP_POLL_MS);
    } else if (!wanted && this.lapTimer !== null) {
      clearInterval(this.lapTimer);
      this.lapTimer = null;
    }
  }

  /**
   * The stems loop the range by themselves; layers do not (their time is the song's), so at each
   * lap they start again by the start rule (§4.4.4) from the range's start and stay with the
   * stems. A lap is scheduled shortly before it, so it begins on the stems' sample.
   */
  private readonly pollLap = (): void => {
    const ctx = this.ctx;
    const loop = this.loop;
    if (!ctx || !loop || this.startedAt === null || !this.rack) return;
    const length = loop.endSec - loop.startSec;
    const from = Math.max(ctx.currentTime, this.startedAt);
    const at = from + (loop.endSec - this.positionAt(from));
    if (!(length > 0) || at > ctx.currentTime + LAP_LOOKAHEAD_SEC) return;
    // The same lap, seen again: the next one is a whole range away.
    if (at - this.lapped < length / 2) return;
    this.lapLayers(this.rack, at, loop.startSec);
  };

  private lapLayers(rack: Rack, at: number, songSec: number): void {
    const undo: (() => void)[] = [];
    for (const stem of this.wanted) {
      if (!stem.place) continue;
      const old = this.voices.get(stem.name);
      if (old) {
        old.voice.source.stop(at);
        undo.push(() => {
          if (old.stopAt !== undefined) old.voice.source.stop(old.stopAt);
          this.voices.set(stem.name, old);
        });
        this.voices.delete(stem.name);
      }
      const buffer = this.layerBuffers.get(stem.url);
      if (buffer) this.sound(rack, stem, buffer, at, songSec, false);
      const next = this.voices.get(stem.name);
      if (next && next !== old) {
        undo.push(() => {
          next.voice.source.stop(0);
          this.sources.delete(next.voice.source);
          if (!old) this.voices.delete(stem.name);
        });
      }
    }
    this.lapped = at;
    this.unlap = () => undo.reverse().forEach((u) => u());
  }

  /** A lap scheduled but not yet begun is taken back: the range it was for has changed. */
  private cancelLap(): void {
    if (this.ctx && this.lapped > this.ctx.currentTime) this.unlap?.();
    this.lapped = -Infinity;
    this.unlap = null;
  }

  /**
   * The playhead (§4.4.3): where the transport is right now, on the audio clock. What is heard is
   * a Hybrid Bus's D behind the graph's start.
   */
  private now(): number {
    const time = this.ctx?.currentTime ?? 0;
    const behind = this.rack?.latencySec?.() ?? 0;
    // Nothing of this run has sounded yet.
    if (this.startedAt === null || time < this.startedAt + behind) {
      return this.positionAt(time);
    }
    return Math.max(0, this.positionAt(time) - behind);
  }

  /** Tells the watchers where the transport is, and again every frame while it plays. */
  private readonly tick = (): void => {
    cancelAnimationFrame(this.frame);
    const seconds = this.now();
    this.watchers.forEach((watcher) => {
      watcher(seconds);
    });
    if (this.state === "playing") {
      this.frame = requestAnimationFrame(this.tick);
    }
  };

  /** Calls `watcher` now and whenever the position moves, until the returned function runs. */
  watch(watcher: Watcher): () => void {
    this.watchers.add(watcher);
    watcher(this.now());
    return () => {
      this.watchers.delete(watcher);
    };
  }

  /** Calls `watcher` with `name`'s level as it sounds, until the returned function runs. */
  watchLevel(name: string, watcher: LevelWatcher): () => void {
    this.meters.set(name, watcher);
    watcher(SILENCE);
    return () => {
      this.meters.delete(name);
    };
  }

  /** Stops the sounding sources, now or at `when`. */
  private release(when?: number): void {
    this.sources.forEach((url, source) => {
      source.onended = null;
      if (when !== undefined) this.holdUntilEnd(source, url);
      source.stop(when);
    });
    this.sources = new Map();
    this.voices.clear();
    this.lapped = -Infinity;
    this.unlap = null;
    this.syncLapTimer();
  }

  /** Stops the transport once every source it keeps has played out. */
  private keep(source: AudioBufferSourceNode, url: string): void {
    source.onended = () => {
      this.sources.delete(source);
      if (this.sources.size === 0) this.stop();
    };
    this.sources.set(source, url);
  }

  /** Starts a stem into its strip; a layer by the start rule (§4.4.4), or not at all. */
  private sound(
    rack: Rack,
    stem: PlayableStem,
    buffer: AudioBuffer,
    when: number,
    offset: number,
    fade: boolean,
  ): void {
    const { name, url, level = 1, place, duckTarget } = stem;
    if (place) this.layerBuffers.set(url, buffer);
    // A control file has no strip. Its param is `undefined` until the bus's worklet has loaded
    // and the target is a member: nothing starts then, and the next `update` tries again.
    let to: AudioNode | AudioParam | undefined;
    if (duckTarget === undefined) {
      const strip = rack.strip(name);
      // Even a layer with nothing to play yet has its meter.
      this.taps.set(name, strip.gate);
      to = strip.input;
    } else {
      to = rack.duckControl?.(duckTarget);
    }
    if (!to) return;
    const start = place ? startRule(offset, place, place.songSec) : null;
    if (place && !start) return;
    const stopAt = start ? when + start.stopAfter : undefined;
    const voice = startVoice(this.context(), buffer, to, {
      when: when + (start?.delay ?? 0),
      offset: start?.offset ?? offset,
      level,
      fade,
      loop: place?.loopSec != null,
      stopAt,
    });
    if (place) this.layerSources.add(voice.source);
    this.applyLoop(voice.source);
    this.keep(voice.source, url);
    this.voices.set(name, {
      voice,
      url,
      level,
      place: placeKey(stem),
      stopAt,
    });
  }

  /** Keeps the file of a source that is about to stop pinned until it has. */
  private holdUntilEnd(source: AudioBufferSourceNode, url: string): void {
    this.fading.set(source, url);
    source.onended = () => {
      this.fading.delete(source);
      this.pin();
    };
  }

  /** Fades a voice out from `when`; its file stays pinned until it has stopped. */
  private retire({ voice, url }: Sounding, when: number): void {
    this.holdUntilEnd(voice.source, url);
    this.sources.delete(voice.source);
    fadeOutVoice(voice, when);
  }

  private pin(): void {
    this.cache.pin(
      [
        ...this.wanted.map((s) => s.url),
        ...[...this.voices.values()].map((v) => v.url),
        ...this.sources.values(),
        ...this.fading.values(),
      ],
      this,
    );
  }

  /**
   * Mixer only: what each stem plays from now on. A running transport follows: a changed file is
   * read while the old one sounds, then crossfaded in at the same position.
   */
  update(stems: PlayableStem[]): Promise<void> | undefined {
    this.wanted = stems;
    this.files = fileKey(stems);
    // Still loading: `play` takes `wanted` from here, and keeps what it loads pinned until then.
    if (this.state === "playing" && this.startedAt === null) return;
    this.pin();
    if (this.state !== "playing") return;
    return this.follow();
  }

  private async follow(): Promise<void> {
    const request = this.request;
    const ctx = this.context();
    // A prep run can change which tracks there are, not only their files.
    const names = new Set(this.wanted.map((s) => s.name));
    this.voices.forEach((old, name) => {
      if (names.has(name)) return;
      this.retire(old, ctx.currentTime + START_DELAY_SEC);
      this.voices.delete(name);
    });
    await Promise.all(
      this.wanted.map(async (wanted) => {
        const { name, url, level = 1 } = wanted;
        const current = this.voices.get(name);
        const place = placeKey(wanted);
        if (current?.url === url && current.place === place) {
          if (current.level === level) return;
          current.level = level;
          const gain = current.voice.level.gain;
          gain.setTargetAtTime(level, ctx.currentTime, GATE_RAMP_SEC);
          return;
        }
        const buffer = await this.cache.get(url);
        const stem = this.wanted.find((s) => s.name === name);
        const old = this.voices.get(name);
        // Another switch, or another transport command, may have come in meanwhile.
        if (request !== this.request || !this.rack) return;
        if (!stem || stem.url !== url || placeKey(stem) !== place) return;
        if (old?.url === url && old.place === place) return;
        const when = ctx.currentTime + START_DELAY_SEC;
        if (old) this.retire(old, when);
        this.sound(this.rack, stem, buffer, when, this.positionAt(when), true);
        this.pin();
        if (!old) void this.addMeters(ctx);
      }),
    );
  }

  /**
   * Mixer only: reads what will play before it is asked to, then the `spare` files as far as
   * the memory budget goes.
   */
  async prepare(stems: PlayableStem[], spare: string[]): Promise<void> {
    this.wanted = stems;
    const ctx = this.context();
    this.pin();
    for (const stem of stems) {
      await this.cache.get(stem.url);
      // Disposed meanwhile: reading on would fill a cache that may just have been cleared.
      if (this.ctx !== ctx) return;
    }
    for (const url of spare) {
      await this.cache.preload(url);
      if (this.ctx !== ctx) return;
    }
  }

  /**
   * Plays all stems together from the current position. While already playing it swaps the
   * files: the old sources sound until the new ones take over.
   */
  async play(stems: PlayableStem[]): Promise<void> {
    const request = ++this.request;
    const ctx = this.context();
    this.names = new Set(stems.map((s) => s.name));
    this.files = fileKey(stems);
    stems.forEach((s) => {
      this.setMute(s.name, s.muted);
    });
    this.setState("playing");
    this.wanted = stems;
    this.pin();
    try {
      const buffers = await Promise.all(
        stems.map((s) => this.cache.get(s.url)),
      );
      await ctx.resume();
      if (request !== this.request) return;
      const when = ctx.currentTime + START_DELAY_SEC;
      const offset = this.positionAt(when);
      this.release(when);
      this.position = offset;
      this.startedAt = when;
      this.rack?.moved?.(when, offset);
      this.syncLapTimer();
      stems.forEach((stem, i) => {
        const buffer = buffers[i] as AudioBuffer;
        if (this.rack) {
          this.sound(this.rack, stem, buffer, when, offset, false);
          return;
        }
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(this.gainFor(stem.name));
        const { place } = stem;
        const start = place ? startRule(offset, place, place.songSec) : null;
        // A layer that has nothing left to play from here makes no sound.
        if (place && !start) return;
        source.loop = place?.loopSec != null;
        this.keep(source, stem.url);
        source.start(when + (start?.delay ?? 0), start?.offset ?? offset);
        if (start) source.stop(when + start.stopAfter);
      });
      this.applyLevels();
      this.pin();
      void this.addMeters(ctx);
      // A switch made while these loaded.
      if (this.rack && this.wanted !== stems) await this.follow();
    } catch (err) {
      if (request !== this.request) return;
      // A failed swap keeps the position; a failed start has nothing to keep.
      if (this.sources.size > 0) this.pause();
      else this.stop();
      throw err;
    }
  }

  /** `play`, but only if the transport is running and the stems' files changed. */
  replace(stems: PlayableStem[]): Promise<void> | undefined {
    if (this.state !== "playing" || fileKey(stems) === this.files) return;
    return this.play(stems);
  }

  /**
   * Moves to `seconds`. While playing, the stems start again from there; otherwise only the
   * position moves, and the start counts as stopped.
   */
  seek(seconds: number, stems: PlayableStem[]): Promise<void> | undefined {
    // A whole sample, so that a voice swapped in later lines up with the rest.
    this.position = Math.round(seconds * SAMPLE_RATE) / SAMPLE_RATE;
    this.startedAt = null;
    if (this.state !== "playing") {
      this.setState(seconds > 0 ? "paused" : "stopped");
      return;
    }
    // Sources are one-shot (§4.4.3): stop them all, `play` makes new ones.
    this.release();
    return this.play(stems);
  }

  pause(): void {
    this.request++;
    // From what was heard: the part still inside a bus's delay plays again on resume.
    this.position = this.now();
    this.startedAt = null;
    this.release();
    this.setState("paused");
  }

  stop(): void {
    this.request++;
    this.position = 0;
    this.startedAt = null;
    this.release();
    this.setState("stopped");
  }

  setMute(name: string, on: boolean): void {
    if (on) this.mutes.add(name);
    else this.mutes.delete(name);
    this.applyLevels();
  }

  /** Replaces the solo set in one step, so no gate passes through a half-made one. */
  replaceSolos(names: Iterable<string>): void {
    this.solos.clear();
    for (const name of names) this.solos.add(name);
    this.applyLevels();
  }

  /**
   * Gives up the decoded files: its own are dropped, shared ones stay for the project's other
   * screen until that needs the room.
   */
  forget(): void {
    this.layerBuffers.clear();
    this.wanted = [];
    // What still fades out for a moment keeps its file until it has stopped.
    this.pin();
    if (!this.shared) this.cache.clear();
  }

  /** Stops everything and gives the audio device back. */
  async dispose(): Promise<void> {
    this.stop();
    const ctx = this.ctx;
    // All of these belong to `ctx`; a `play` from here on starts afresh.
    this.ctx = null;
    this.metering = null;
    this.gains.clear();
    this.taps.clear();
    this.tapped.clear();
    this.forget();
    this.fading.forEach((_, source) => {
      source.onended = null;
    });
    this.fading.clear();
    this.cache.unpin(this);
    this.rack = null;
    await ctx?.close();
  }
}
