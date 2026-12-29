import { describe, expect, it } from "vitest";

import {
  averageLufs,
  formatLufs,
  laneRange,
  parseLoudness,
  type Curve,
} from "./loudness";

function curve(values: number[]): Curve {
  return { values: Float32Array.from(values), hopMs: 100, windowMs: 3000 };
}

it("reads little-endian float32, silence being −∞", () => {
  const bytes = new DataView(new ArrayBuffer(8));
  bytes.setFloat32(0, -14.5, true);
  bytes.setFloat32(4, -Infinity, true);
  expect([...parseLoudness(bytes.buffer)]).toEqual([-14.5, -Infinity]);
});

describe("averageLufs", () => {
  // Value i covers the 3 s from i × 100 ms, so it is centred 1.5 s later.
  const values = [
    ...Array<number>(50).fill(-14),
    ...Array<number>(50).fill(-20),
  ];

  it("averages the windows centred inside the section", () => {
    expect(averageLufs(curve(values), 0, 5)).toBeCloseTo(-14, 6);
    expect(averageLufs(curve(values), 10, 20)).toBeCloseTo(-20, 6);
  });

  it("averages energy, not decibels", () => {
    // 10·log10((10^-1 + 10^-2) / 2) = -12.596
    expect(averageLufs(curve([-10, -20]), 0, 10)).toBeCloseTo(-12.596, 3);
  });

  it("has nothing for a section the curve does not reach", () => {
    expect(averageLufs(curve(values), 50, 60)).toBeNull();
  });

  it("is −∞ over pure silence", () => {
    expect(averageLufs(curve([-Infinity, -Infinity]), 0, 10)).toBe(-Infinity);
  });
});

it("formats for the section strip", () => {
  expect(formatLufs(-14.04)).toBe("−14.0 LUFS");
  expect(formatLufs(-Infinity)).toBe("−∞ LUFS");
  expect(formatLufs(null)).toBe("–");
});

describe("laneRange", () => {
  it("shows 24 LU below the loudest value, rounded up to 3", () => {
    expect(laneRange(curve([-20, -9.5, -14, -Infinity]))).toEqual({
      top: -9,
      bottom: -33,
    });
  });

  it("copes with a curve that has no sound", () => {
    expect(laneRange(curve([-Infinity]))).toEqual({ top: 0, bottom: -24 });
  });
});
