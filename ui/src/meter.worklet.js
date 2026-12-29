/**
 * The meter AudioWorklet (SPEC §4.4.2): peak and RMS of its input, over all channels, posted at
 * 30 Hz, and the correlation of its first two channels (§4.7.6). Plain JavaScript, because the build copies it as it is: a file of its own is what the
 * production CSP (§8) lets `addModule` load.
 */
/* global AudioWorkletProcessor, registerProcessor, sampleRate */

const POSTS_PER_SECOND = 30;
/** Frames in a render quantum, for when nothing is connected and there is no array to ask. */
const QUANTUM = 128;
/** The correlation is exponentially weighted, with a time constant of 400 ms (§4.7.6). */
const CORRELATION_WINDOW_SEC = 0.4;
/** Below this the channels carry no signal to correlate. */
const SILENT = 1e-9;

class Meter extends AudioWorkletProcessor {
  peak = 0;
  /** Sum over frames of the mean square of the channels. */
  power = 0;
  frames = 0;
  /** Frames since a post was due; the remainder carries over, so the rate averages 30 Hz. */
  due = 0;
  /** Decayed sums of L·L, R·R and L·R: each older frame counts a little less. */
  ll = 0;
  rr = 0;
  lr = 0;
  forget = Math.exp(-1 / (CORRELATION_WINDOW_SEC * sampleRate));

  correlation() {
    const scale = Math.sqrt(this.ll * this.rr);
    return scale < SILENT ? 0 : this.lr / scale;
  }

  process([input = []]) {
    const frames = input[0]?.length ?? QUANTUM;
    for (const channel of input) {
      for (const sample of channel) {
        this.peak = Math.max(this.peak, Math.abs(sample));
        this.power += (sample * sample) / input.length;
      }
    }
    const [left, right = left] = input;
    for (let i = 0; left && i < left.length; i++) {
      this.ll = this.ll * this.forget + left[i] * left[i];
      this.rr = this.rr * this.forget + right[i] * right[i];
      this.lr = this.lr * this.forget + left[i] * right[i];
    }
    this.frames += frames;
    this.due += frames;
    if (this.due >= sampleRate / POSTS_PER_SECOND) {
      this.due -= sampleRate / POSTS_PER_SECOND;
      this.port.postMessage({
        peak: this.peak,
        rms: Math.sqrt(this.power / this.frames),
        correlation: this.correlation(),
      });
      this.peak = this.power = this.frames = 0;
    }
    return true;
  }
}

registerProcessor("meter", Meter);
