/**
 * The Hybrid Bus processors (SPEC §4.8.13), every one registered here. Plain JavaScript, because
 * the build copies it as it is: a file of its own is what the production CSP (§8) lets
 * `addModule` load.
 *
 * - `bus-delay`: an integer delay of D base-rate samples, for a path outside the bus (H4). Not a
 *   `DelayNode`, whose fractional delay time is not guaranteed to land on whole samples.
 * - `bus-sat`: the sat slot. Always delays by D; when its `mix` is above 0 it adds `sat`, a tanh
 *   between 4x linear-phase FIRs (the engine's `hybrid_bus._oversampled_tanh`, sample for sample).
 * - `bus-wasm`: loads a WebAssembly module in this scope and calls its exports on request. Spike
 *   S6: `new WebAssembly.Module(bytes)` compiles synchronously here. The kernels' modules (glue)
 *   are built on the same two lines, in `instantiate`.
 * - `master-wobble`: the mastering chain's wow and flutter (§4.7.3): the engine's own kernel, held
 *   back so that it is `rest` samples late whatever its depth.
 * - `bus-glue`: the glue compressor on the bus sum: the `dsp-kernels` WASM, `mix` of it over the
 *   input (no look-ahead, so no delay). A `mix` of 0 passes the input through untouched.
 *
 * Parameters that change while playing are `AudioParam`s, read sample by sample while they move
 * (`moving`): a 10 ms ramp read once per 128-frame quantum would be a staircase of three or four
 * jumps.
 */
/* global AudioWorkletProcessor, registerProcessor, sampleRate, currentFrame */

/** The parameter's `values` change within this quantum. It only ever ramps, so its ends tell. */
const moving = (values) => values[0] !== values[values.length - 1];

/** The most recent `n` samples, newest first, in one array that never needs unwrapping. */
class History {
  constructor(n) {
    this.n = n;
    this.buf = new Float64Array(2 * n);
    this.at = 0;
  }

  push(x) {
    this.at = this.at === 0 ? this.n - 1 : this.at - 1;
    this.buf[this.at] = this.buf[this.at + this.n] = x;
  }

  /** `sum(taps[k] * x[newest - k])`. */
  dot(taps) {
    const { buf, at } = this;
    let sum = 0;
    for (let k = 0; k < taps.length; k++) sum += taps[k] * buf[at + k];
    return sum;
  }

  clear() {
    this.buf.fill(0);
    this.at = 0;
  }
}

/** `upfirdn(taps, x, up=2)`, one input at a time: two outputs each. */
class Up2 {
  constructor(taps) {
    this.even = taps.filter((_, i) => i % 2 === 0);
    this.odd = taps.filter((_, i) => i % 2 === 1);
    this.history = new History(this.even.length);
    this.out = [0, 0];
  }

  push(x) {
    this.history.push(x);
    this.out[0] = this.history.dot(this.even);
    this.out[1] = this.history.dot(this.odd);
    return this.out;
  }
}

/** `upfirdn(taps, x, down=2)`, one input at a time: an output for every other one. */
class Down2 {
  constructor(taps) {
    this.taps = taps;
    this.history = new History(taps.length);
    this.pending = false;
  }

  /** The output this input completes, or `null`. */
  push(x) {
    this.history.push(x);
    this.pending = !this.pending;
    return this.pending ? this.history.dot(this.taps) : null;
  }
}

/** One channel of the sat slot. */
class Sat {
  constructor(delay, [h1, h2]) {
    this.delay = delay;
    // Twice the delay is all that the filters remember.
    this.line = new Float64Array(2 * delay + 1);
    this.at = 0;
    // The zero-stuffing halves what the up path carries: the taps are scaled by 2 (the contract).
    this.up1 = new Up2(h1.map((t) => 2 * t));
    this.up2 = new Up2(h2.map((t) => 2 * t));
    this.down2 = new Down2(h2);
    this.down1 = new Down2(h1);
    this.cold = true;
  }

  /** `x` delayed by D, with `sat` mixed in by `mix` (0..1) at drive gain `k`. */
  process(x, mix, k) {
    const { line, at, delay } = this;
    const size = line.length;
    line[at] = x;
    const dry = line[(at + size - delay) % size];
    this.at = (at + 1) % size;
    if (mix <= 0) {
      this.cold = true;
      return dry;
    }
    if (this.cold) {
      // Out of use, the filters did not see the signal: play them what they missed, so that they
      // come in with the sound that is there and not with an onset.
      for (const f of [this.up1, this.up2, this.down2, this.down1])
        f.history.clear();
      this.down2.pending = this.down1.pending = false;
      this.cold = false;
      for (let i = 1; i < size; i++) this.saturated(line[(at + i) % size], k);
    }
    return (1 - mix) * dry + mix * this.saturated(x, k);
  }

  /** The oversampled tanh at `x`: what went in D samples ago. */
  saturated(x, k) {
    let wet = 0;
    for (const u of this.up1.push(x)) {
      for (const v of this.up2.push(u)) {
        const d = this.down2.push(Math.tanh(k * v) / k);
        if (d === null) continue;
        const y = this.down1.push(d);
        if (y !== null) wet = y;
      }
    }
    return wet;
  }
}

class BusDelay extends AudioWorkletProcessor {
  constructor({ processorOptions: { frames } }) {
    super();
    this.lines = [0, 1].map(() => new Float32Array(Math.max(frames, 1)));
    this.passes = frames === 0;
    this.at = 0;
  }

  process([input], [output]) {
    const frames = output[0].length;
    output.forEach((out, c) => {
      const from = input[c];
      const line = this.lines[c];
      let pos = this.at;
      for (let i = 0; i < frames; i++) {
        const x = from ? from[i] : 0;
        if (this.passes) {
          out[i] = x;
          continue;
        }
        out[i] = line[pos];
        line[pos] = x;
        pos = (pos + 1) % line.length;
      }
    });
    if (!this.passes) this.at = (this.at + frames) % this.lines[0].length;
    return true;
  }
}

class BusSat extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      {
        name: "mix",
        defaultValue: 0,
        minValue: 0,
        maxValue: 1,
        automationRate: "a-rate",
      },
      {
        name: "driveDb",
        defaultValue: 1.5,
        minValue: 0,
        maxValue: 24,
        automationRate: "a-rate",
      },
    ];
  }

  constructor({ processorOptions: { frames, taps } }) {
    super();
    this.channels = [0, 1].map(() => new Sat(frames, taps));
  }

  process([input], [output], parameters) {
    const { mix, driveDb } = parameters;
    const [mixMoves, driveMoves] = [moving(mix), moving(driveDb)];
    const gain = 10 ** (driveDb[0] / 20);
    output.forEach((out, c) => {
      const from = input[c];
      const channel = this.channels[c];
      for (let i = 0; i < out.length; i++) {
        out[i] = channel.process(
          from ? from[i] : 0,
          mixMoves ? mix[i] : mix[0],
          driveMoves ? 10 ** (driveDb[i] / 20) : gain,
        );
      }
    });
    return true;
  }
}

/** The exports of a WebAssembly module compiled and instantiated in this scope (Spike S6). */
function instantiate(bytes, imports = {}) {
  return new WebAssembly.Instance(new WebAssembly.Module(bytes), imports)
    .exports;
}

class BusWasm extends AudioWorkletProcessor {
  constructor({ processorOptions: { bytes, imports = {} } }) {
    super();
    this.exports = instantiate(bytes, imports);
    this.port.onmessage = ({ data: { call, args = [] } }) => {
      this.port.postMessage({ result: this.exports[call](...args) });
    };
    this.port.postMessage({ exports: Object.keys(this.exports) });
  }

  process() {
    return true;
  }
}

registerProcessor("bus-delay", BusDelay);
registerProcessor("bus-sat", BusSat);
const GLUE_QUANTUM = 128;
/** The kernel's parameters, in the order `glue_new` and `glue_set` take them after `sr`. */
const GLUE_KNOBS = [
  { name: "thresholdDb", defaultValue: -20, minValue: -60, maxValue: 0 },
  { name: "ratio", defaultValue: 2, minValue: 1, maxValue: 20 },
  { name: "kneeDb", defaultValue: 6, minValue: 0, maxValue: 24 },
  { name: "attackMs", defaultValue: 20, minValue: 0.1, maxValue: 1000 },
  { name: "releaseMs", defaultValue: 200, minValue: 1, maxValue: 5000 },
  { name: "makeupDb", defaultValue: 0, minValue: -24, maxValue: 24 },
];

class BusGlue extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: "mix", defaultValue: 0, minValue: 0, maxValue: 1 },
      ...GLUE_KNOBS,
    ].map((d) => ({ ...d, automationRate: "a-rate" }));
  }

  constructor({ processorOptions: { bytes } }) {
    super();
    try {
      this.kernels = instantiate(bytes);
    } catch (err) {
      // Without the kernel the bus plays on, uncompressed, rather than going silent.
      this.kernels = null;
      this.port.postMessage({ error: String(err) });
    }
    this.handle = 0;
    this.values = [];
    this.view = null;
    this.viewOf = null;
  }

  /** A compressor with no history, at these knob values. */
  start(values) {
    this.handle = this.kernels.glue_new(sampleRate, ...values, GLUE_QUANTUM);
    this.values = values;
  }

  /** Out of use: the next use starts from no reduction, as the engine's render does. */
  stop() {
    if (this.handle) this.kernels.glue_free(this.handle);
    this.handle = 0;
  }

  /** The two planes of the handle: left then right, `GLUE_QUANTUM` samples each. */
  planes() {
    const { memory, glue_planes: at } = this.kernels;
    if (this.viewOf !== memory.buffer) {
      this.viewOf = memory.buffer;
      this.view = new Float32Array(
        memory.buffer,
        at(this.handle),
        2 * GLUE_QUANTUM,
      );
    }
    return this.view;
  }

  process([input], [output], parameters) {
    const { mix } = parameters;
    const mixMoves = moving(mix);
    const frames = output[0].length;
    const dry = output.map((_, c) => input[c] ?? new Float32Array(frames));
    if ((!mixMoves && mix[0] <= 0) || !this.kernels) {
      this.stop();
      output.forEach((out, c) => out.set(dry[c]));
      return true;
    }
    // The kernel holds its knobs through a call: while one moves, a call is one sample.
    const knobs = GLUE_KNOBS.map(({ name }) => parameters[name]);
    const step = knobs.some(moving) ? 1 : GLUE_QUANTUM;
    for (let at = 0; at < frames; at += step) {
      const n = Math.min(step, frames - at);
      const values = knobs.map((v) => (moving(v) ? v[at] : v[0]));
      if (!this.handle) this.start(values);
      else if (values.some((v, i) => v !== this.values[i])) {
        this.kernels.glue_set(this.handle, sampleRate, ...values);
        this.values = values;
      }
      const planes = this.planes();
      dry.forEach((x, c) => {
        planes.set(x.subarray(at, at + n), c * GLUE_QUANTUM);
      });
      this.kernels.glue_process(this.handle, n);
      output.forEach((out, c) => {
        for (let i = 0; i < n; i++) {
          const wet = planes[c * GLUE_QUANTUM + i];
          const m = mixMoves ? mix[at + i] : mix[0];
          out[at + i] = m === 1 ? wet : (1 - m) * dry[c][at + i] + m * wet;
        }
      });
    }
    return true;
  }
}

/** The kernels' module for every wobble in this scope: compiling it again would take time. */
let wobbleKernels = null;

/**
 * Wow and flutter, and gain drift: the engine's kernels. `song` says where in the song the input
 * is (`{ at, frame }`: at the context's frame `at` the input is the song's `frame`), so that both
 * move as in the render of the whole song. A loop is not followed: only the exact preview loops,
 * the live one is not heard then, and the player tells the place again when the loop ends.
 */
class MasterWobble extends AudioWorkletProcessor {
  constructor({ processorOptions }) {
    super();
    const { bytes, wow, drift, rest, song } = processorOptions;
    wobbleKernels ??= instantiate(bytes);
    const kernels = wobbleKernels;
    this.wow = wow ? kernels.wow_new(sampleRate, ...wow, 128) : 0;
    this.drift = drift ? kernels.drift_new(sampleRate, ...drift, 128) : 0;
    /** The kernels that are on, in their order, each with its view of its own planes. */
    this.stages = [
      [this.wow, kernels.wow_planes, kernels.wow_process],
      [this.drift, kernels.drift_planes, kernels.drift_process],
    ]
      .filter(([handle]) => handle)
      .map(([handle, at, run]) => ({ handle, at, run, view: null }));
    const spare = rest - (this.wow ? kernels.wow_latency(this.wow) : 0);
    this.lines = [0, 1].map(() => new Float32Array(Math.max(spare, 0)));
    this.pos = 0;
    this.song = song ?? null;
    /** The song frame the kernels are at. */
    this.frame = 0;
    this.done = false;
    this.port.onmessage = ({ data }) => {
      if (data !== "free") {
        this.song = data;
        return;
      }
      if (this.wow) kernels.wow_free(this.wow);
      if (this.drift) kernels.drift_free(this.drift);
      this.done = true;
    };
  }

  /** Puts the kernels where the song is, when they are not there. */
  follow() {
    if (!this.song) return;
    const want = this.song.frame + (currentFrame - this.song.at);
    if (want < 0 || want === this.frame) return;
    if (this.wow) wobbleKernels.wow_seek(this.wow, want);
    if (this.drift) wobbleKernels.drift_seek(this.drift, want);
    this.frame = want;
  }

  process([input], [output]) {
    if (this.done) return false;
    const { memory } = wobbleKernels;
    const frames = output[0].length;
    this.follow();
    this.frame += frames;
    let planes = null;
    for (const stage of this.stages) {
      // The memory may have grown, and moved: then the old view is empty.
      if (!stage.view?.length) {
        stage.view = new Float32Array(
          memory.buffer,
          stage.at(stage.handle),
          256,
        );
      }
      if (planes) {
        stage.view.set(planes);
      } else {
        stage.view.fill(0);
        input.forEach((channel, c) => stage.view.set(channel, c * 128));
      }
      stage.run(stage.handle, frames);
      planes = stage.view;
    }
    output.forEach((out, c) => {
      const line = this.lines[c];
      let pos = this.pos;
      for (let i = 0; i < frames; i++) {
        // With neither kernel there, the input only waits.
        const x = planes ? planes[c * 128 + i] : (input[c]?.[i] ?? 0);
        if (line.length === 0) {
          out[i] = x;
          continue;
        }
        out[i] = line[pos];
        line[pos] = x;
        pos = (pos + 1) % line.length;
      }
    });
    const { length } = this.lines[0];
    if (length) this.pos = (this.pos + frames) % length;
    return true;
  }
}

registerProcessor("master-wobble", MasterWobble);
registerProcessor("bus-wasm", BusWasm);
registerProcessor("bus-glue", BusGlue);
