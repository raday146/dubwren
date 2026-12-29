import { describe, expect, it } from "vitest";

import { startRule } from "./placement";

const END = 100;
const plain = { offsetSec: 10, loopSec: null, lengthSec: 20 };
const loop = { offsetSec: 10, loopSec: 4, lengthSec: 4 };

describe("the start rule of a layer (SPEC §4.4.4)", () => {
  it("waits for its offset when the play position is before it", () => {
    expect(startRule(3, plain, END)).toEqual({
      delay: 7,
      offset: 0,
      stopAfter: 97,
    });
  });

  it("starts at once, inside the file, when the position is past the offset", () => {
    expect(startRule(15, plain, END)).toEqual({
      delay: 0,
      offset: 5,
      stopAfter: 85,
    });
  });

  it("plays nothing of a file that has ended before the position", () => {
    expect(startRule(31, plain, END)).toBeNull();
  });

  it("starts a loop at (t - offset) mod the period", () => {
    expect(startRule(23, loop, END)).toEqual({
      delay: 0,
      offset: 1,
      stopAfter: 77,
    });
    expect(startRule(14, loop, END)?.offset).toBe(0);
  });

  it("is cut at the end of the song, and plays nothing from there", () => {
    expect(startRule(0, loop, END)?.stopAfter).toBe(END);
    expect(startRule(END, loop, END)).toBeNull();
    expect(startRule(0, { ...plain, offsetSec: END }, END)).toBeNull();
  });

  it("places a layer on a whole sample, as the render does, so an offset plus a nudge agrees", () => {
    // 0.2371 s + 17 ms = 0.2541 s = 11205.8 samples: the render rounds to 11206.
    const placed = { offsetSec: 0.2541, loopSec: 1, lengthSec: 1 };
    expect(startRule(0, placed, END)?.delay).toBe(11206 / 44_100);
    // And a start inside the loop counts from that same sample.
    expect(startRule(1, placed, END)?.offset).toBeCloseTo(
      1 - 11206 / 44_100,
      12,
    );
  });
});
