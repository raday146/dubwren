import { describe, expect, it } from "vitest";

import { columnsFor, parsePeaks, pickLevel, tilePeaks } from "./peaks";

/** Little-endian Float32 bytes, as the engine writes them. */
function bytes(values: number[]): ArrayBuffer {
  const view = new DataView(new ArrayBuffer(values.length * 4));
  values.forEach((v, i) => {
    view.setFloat32(i * 4, v, true);
  });
  return view.buffer;
}

describe("pickLevel", () => {
  const levels = [256, 1024, 4096];

  it("takes the coarsest level that still has a pair for every pixel", () => {
    // 10 s at 44.1 kHz over 800 px is 551 samples per pixel.
    expect(pickLevel(441_000, 800, levels)).toBe(256);
    // 60 s over 800 px is 3307: 1024 is the coarsest that is not coarser than the screen.
    expect(pickLevel(2_646_000, 800, levels)).toBe(1024);
    expect(pickLevel(4 * 60 * 44_100, 800, levels)).toBe(4096);
  });

  it("falls back to the finest level for very short stems", () => {
    expect(pickLevel(1000, 800, levels)).toBe(256);
  });
});

describe("parsePeaks", () => {
  it("splits channel-after-channel [min, max] pairs", () => {
    // 2 channels x 2 pixels
    const [left, right] = parsePeaks(
      bytes([-0.5, 0.5, -1, 0.25, 0, 0, -0.125, 0.75]),
      2,
    );
    expect(Array.from(left ?? [])).toEqual([-0.5, 0.5, -1, 0.25]);
    expect(Array.from(right ?? [])).toEqual([0, 0, -0.125, 0.75]);
  });
});

describe("columnsFor", () => {
  it("merges pairs into one [min, max] per column", () => {
    const pairs = new Float32Array([-1, 0, 0, 1, -0.5, 0.5, -0.25, 0.25]); // 4 pixels
    expect(Array.from(columnsFor(pairs, 2))).toEqual([-1, 1, -0.5, 0.5]);
  });

  it("repeats a pixel when there are fewer pixels than columns", () => {
    const pairs = new Float32Array([-0.5, 0.5, -1, 1]); // 2 pixels over 4 columns
    expect(Array.from(columnsFor(pairs, 4))).toEqual([
      -0.5, 0.5, -0.5, 0.5, -1, 1, -1, 1,
    ]);
  });
});

describe("tilePeaks", () => {
  it("goes round the loop's region, from a place inside it", () => {
    const pairs = new Float32Array([-1, 1, -2, 2, -3, 3, -4, 4]); // 4 pixels
    // The region is the 2nd and 3rd pixel; one pixel of it is over already.
    const loop = { from: 1, start: 1, period: 2 };
    expect(Array.from(tilePeaks(pairs, 4, loop))).toEqual([
      -3, 3, -2, 2, -3, 3, -2, 2,
    ]);
  });

  it("stays on the loop's period when that is no whole number of pixels", () => {
    const pairs = new Float32Array([-1, 1, -2, 2, -3, 3]);
    const highs = tilePeaks(pairs, 10, {
      from: 0,
      start: 0,
      period: 2.5,
    }).filter((_, i) => i % 2 === 1);
    // Every second lap starts on a whole pixel: 0, 5, 10.
    expect(Array.from(highs)).toEqual([1, 2, 3, 1, 2, 1, 2, 3, 1, 2]);
  });
});
