/** The meter AudioWorklet (SPEC §4.4.2, §4.7.6): peak, RMS and correlation, posted at 30 Hz. */
import { beforeAll, describe, expect, it, vi } from "vitest";

interface Processor {
  port: { postMessage: ReturnType<typeof vi.fn> };
  process: (inputs: Float32Array[][]) => boolean;
}

/** A Web Audio render quantum. */
const QUANTUM = 128;
const RATE = 44_100;
const registered = new Map<string, new () => Processor>();

beforeAll(async () => {
  vi.stubGlobal("sampleRate", RATE);
  vi.stubGlobal(
    "AudioWorkletProcessor",
    class {
      port = { postMessage: vi.fn() };
    },
  );
  vi.stubGlobal(
    "registerProcessor",
    (name: string, ctor: new () => Processor) => registered.set(name, ctor),
  );
  // @ts-expect-error -- plain JS with no exports, imported for the registration it does.
  await import("./meter.worklet.js");
});

function meter(): Processor {
  const Meter = registered.get("meter");
  if (!Meter) throw new Error("no `meter` processor");
  return new Meter();
}

/** Runs `seconds` of `channels` signals through a new meter and returns what it posted. */
function run(
  channels: ((frame: number) => number)[],
  seconds: number,
): { peak: number; rms: number; correlation?: number }[] {
  const processor = meter();
  for (let at = 0; at < seconds * RATE; at += QUANTUM) {
    const input = channels.map((signal) =>
      Float32Array.from({ length: QUANTUM }, (_, i) => signal(at + i)),
    );
    expect(processor.process([input])).toBe(true);
  }
  return processor.port.postMessage.mock.calls.map((call) => call[0]);
}

/** 441 Hz: 100 samples a period. */
const sine =
  (amplitude: number) =>
  (frame: number): number =>
    amplitude * Math.sin((2 * Math.PI * frame) / 100);

describe("meter worklet", () => {
  it("reads the peak and RMS of a known sine", () => {
    const [level] = run([sine(0.5), sine(0.5)], 0.1);
    expect(level?.peak).toBeCloseTo(0.5, 4);
    // 0.5 / √2.
    expect(level?.rms).toBeCloseTo(0.354, 2);
  });

  it("takes the peak of the loudest channel and the RMS of both", () => {
    const [level] = run([() => -0.8, () => 0], 0.1);
    expect(level?.peak).toBeCloseTo(0.8, 4);
    // √((0.64 + 0) / 2).
    expect(level?.rms).toBeCloseTo(0.566, 3);
  });

  it("reads the correlation of left and right: +1 for the same signal, −1 for opposite, 0 for unrelated", () => {
    const last = (
      channels: ((frame: number) => number)[],
    ): number | undefined => run(channels, 1).at(-1)?.correlation;
    const quarter = (frame: number): number =>
      0.5 * Math.sin((2 * Math.PI * frame) / 100 + Math.PI / 2);
    expect(last([sine(0.5), sine(0.5)])).toBeCloseTo(1, 3);
    expect(last([sine(0.5), (f) => -sine(0.5)(f)])).toBeCloseTo(-1, 3);
    expect(last([sine(0.5), quarter])).toBeCloseTo(0, 2);
    // Level does not matter, only the shape.
    expect(last([sine(0.5), sine(0.05)])).toBeCloseTo(1, 3);
  });

  it("reads 0 correlation for silence, and 1 for a mono input", () => {
    expect(run([() => 0, () => 0], 0.1)[0]?.correlation).toBe(0);
    expect(run([sine(0.5)], 0.1)[0]?.correlation).toBeCloseTo(1, 3);
  });

  it("follows the last few hundred milliseconds, not the whole song", () => {
    // 1 s of identical channels, then 2 s of opposite ones.
    const left = sine(0.5);
    const right = (frame: number): number =>
      frame < RATE ? left(frame) : -left(frame);
    expect(run([left, right], 3).at(-1)?.correlation).toBeCloseTo(-1, 1);
  });

  it("forgets a window once it is posted", () => {
    const levels = run([(frame) => (frame < 1000 ? 0.9 : 0)], 0.2);
    expect(levels[0]?.peak).toBeCloseTo(0.9, 4);
    expect(levels[1]).toMatchObject({ peak: 0, rms: 0 });
  });

  it("posts 30 times a second", () => {
    expect(run([sine(0.5)], 2)).toHaveLength(60);
  });

  it("reads silence when nothing is connected to it", () => {
    const processor = meter();
    for (let at = 0; at < RATE / 10; at += QUANTUM) processor.process([[]]);
    expect(processor.port.postMessage.mock.calls[0]?.[0]).toMatchObject({
      peak: 0,
      rms: 0,
      correlation: 0,
    });
  });
});
