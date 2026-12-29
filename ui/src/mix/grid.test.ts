import { describe, expect, it } from "vitest";

import { gridLines, type Grid } from "./grid";

const bars = (n: Grid["bars"]): Grid => ({
  mode: "bars",
  bars: n,
  seconds: 10,
});

describe("bar lines", () => {
  // 120 BPM in 4/4 is a 2 s bar, so every 8 bars is 16 s from the first beat.
  it("fall every N bars from the first-beat marker", () => {
    const lines = gridLines(bars(8), { value: 120, firstBeatSec: 0.5 }, 60);
    expect(lines.map((l) => l.sec)).toEqual([0.5, 16.5, 32.5, 48.5]);
    expect(lines.map((l) => l.label)).toEqual(["1", "9", "17", "25"]);
  });

  it("also run back before the first beat, without a bar number", () => {
    const lines = gridLines(bars(1), { value: 120, firstBeatSec: 3 }, 8);
    expect(lines.map((l) => l.sec)).toEqual([1, 3, 5, 7]);
    expect(lines.map((l) => l.label)).toEqual(["", "1", "2", "3"]);
  });

  it.each([1, 2, 4, 16] as const)("step by %i bars", (n) => {
    const [a, b] = gridLines(bars(n), { value: 90, firstBeatSec: 0 }, 600);
    // A 90 BPM bar is 8/3 s.
    expect((b?.sec ?? 0) - (a?.sec ?? 0)).toBeCloseTo((8 / 3) * n, 9);
  });

  it("need a tempo", () => {
    expect(gridLines(bars(8), { value: null, firstBeatSec: 0 }, 60)).toEqual(
      [],
    );
  });
});

describe("time lines", () => {
  it("fall on exact multiples of the interval from 0:00, labelled mm:ss", () => {
    const grid: Grid = { mode: "time", bars: 8, seconds: 30 };
    const lines = gridLines(grid, { value: 87.3, firstBeatSec: 1.234 }, 125);
    expect(lines.map((l) => l.sec)).toEqual([0, 30, 60, 90, 120]);
    expect(lines.map((l) => l.label)).toEqual([
      "0:00",
      "0:30",
      "1:00",
      "1:30",
      "2:00",
    ]);
  });

  it("do not need a tempo", () => {
    const grid: Grid = { mode: "time", bars: 8, seconds: 5 };
    const lines = gridLines(grid, { value: null, firstBeatSec: 0 }, 12);
    expect(lines.map((l) => l.sec)).toEqual([0, 5, 10]);
  });
});

it("draws nothing when off", () => {
  const grid: Grid = { mode: "off", bars: 8, seconds: 10 };
  expect(gridLines(grid, { value: 120, firstBeatSec: 0 }, 60)).toEqual([]);
});
