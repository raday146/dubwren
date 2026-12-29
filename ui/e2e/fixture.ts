/**
 * Signals and measures shared by the audio tests' Node side and their page side, so that both
 * make the same samples. Free of imports: Playwright loads it in Node, Vite in the page.
 */

export const RATE = 44_100;

/**
 * What a live context does now and then, made certain: by the time the audio thread takes a
 * change, the `currentTime` it was made at is `blocks` render quanta ago. An offline context
 * waits for its page, so nothing is ever late there by itself.
 */
export function runLate(ctx: BaseAudioContext, blocks: number): void {
  const clock = Object.getOwnPropertyDescriptor(
    BaseAudioContext.prototype,
    "currentTime",
  );
  Object.defineProperty(ctx, "currentTime", {
    get: () =>
      Math.max(0, (clock?.get?.call(ctx) as number) - (blocks * 128) / RATE),
  });
}

export interface SignalSpec {
  /** A sine of this frequency; without it, noise from `seed`. */
  hz?: number;
  amp: number;
  seed?: number;
  /** Start phase of a sine, in cycles. */
  phase?: number;
  /** Mono or stereo (both channels alike). */
  channels?: 1 | 2;
}

export function samples(
  { hz, amp, seed: start = 1, phase = 0 }: SignalSpec,
  frames: number,
  from = 0,
): Float32Array {
  let seed = start;
  return Float32Array.from({ length: frames }, (_, i) => {
    if (hz)
      return amp * Math.sin(2 * Math.PI * (phase + (hz * (i + from)) / RATE));
    seed = (seed * 48_271) % 2_147_483_647;
    return amp * ((seed / 2_147_483_647) * 2 - 1);
  });
}

export function channelsOf(spec: SignalSpec, frames: number): Float32Array[] {
  const data = samples(spec, frames);
  return spec.channels === 1 ? [data] : [data, data];
}

const WINDOW = 88; // 2 ms

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2
    ? (sorted[mid] ?? 0)
    : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/**
 * The worst seam's largest 2 ms second-difference energy over the body median, in dB (SPEC
 * §4.4.4, the seam gates). A seam is every `period` samples; `n` is the mode's ramp length.
 */
export function seamExcessDb(
  y: ArrayLike<number>,
  period: number,
  n: number,
): number {
  const d2 = Array.from({ length: y.length - 2 }, (_, i) => {
    const v = (y[i + 2] ?? 0) - 2 * (y[i + 1] ?? 0) + (y[i] ?? 0);
    return v * v;
  });
  const sums = [0];
  d2.forEach((v, i) => sums.push((sums[i] ?? 0) + v));
  const energy = Array.from(
    { length: d2.length - WINDOW + 1 },
    (_, j) => (sums[j + WINDOW] ?? 0) - (sums[j] ?? 0),
  );
  const body = energy.map(() => true);
  const seams: number[] = [];
  for (let seam = period; seam < y.length - n + 1; seam += period) {
    let worst = 0;
    // A window covers samples [j, j + WINDOW + 2).
    for (
      let j = Math.max(0, seam - n - WINDOW - 1);
      j < Math.min(energy.length, seam + n);
      j++
    ) {
      worst = Math.max(worst, energy[j] ?? 0);
      body[j] = false;
    }
    seams.push(worst);
  }
  if (seams.length < 3) throw new Error("fewer than 3 seams");
  const rest = energy.filter((_, j) => body[j]);
  return 10 * Math.log10(Math.max(...seams) / median(rest));
}

/** RMS of the difference of two signals, in dBFS. */
export function residualDb(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += ((a[i] ?? 0) - (b[i] ?? 0)) ** 2;
  return 10 * Math.log10(sum / a.length);
}
