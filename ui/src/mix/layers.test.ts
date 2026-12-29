import { describe, expect, it } from "vitest";

import { dropOffset, filenameBpm, newLayer, tempoMismatch } from "./layers";

describe("a new layer", () => {
  it("starts at −28 dB, centred, unfiltered and not looping (§4.4.4)", () => {
    const layer = newLayer(
      { id: "aux-1", name: "Rain bed", file: "layers/aux-1.wav" },
      2.5,
    );
    expect(layer).toMatchObject({
      id: "aux-1",
      kind: "aux",
      name: "Rain bed",
      file: "layers/aux-1.wav",
      variant: "raw",
      trimDb: -28,
      faderDb: 0,
      pan: 0,
      hpf: { enabled: false },
      lpf: { enabled: false },
      mute: false,
      solo: false,
      offsetSec: 2.5,
      loop: { enabled: false },
    });
  });
});

describe("the tempo a file name says", () => {
  it.each([
    ["break_90bpm.wav", 90],
    ["Amen Break 172 BPM", 172],
    ["loop-bpm120", 120],
    ["vinyl 87.5bpm", 87.5],
    ["rain bed", null],
    ["take 2024", null],
  ])("%s", (name, bpm) => {
    expect(filenameBpm(name)).toBe(bpm);
  });
});

describe("tempoMismatch (§4.4.6)", () => {
  it("warns beyond 1 % with the ratio of the layer to the project", () => {
    expect(tempoMismatch("break_90bpm", 100)).toEqual({
      layerBpm: 90,
      ratio: 0.9,
    });
  });

  it("is silent within 1 %, without a tempo on either side", () => {
    expect(tempoMismatch("break_100bpm", 100.9)).toBeNull();
    expect(tempoMismatch("break_100bpm", null)).toBeNull();
    expect(tempoMismatch("rain", 100)).toBeNull();
  });
});

describe("where a drop lands", () => {
  const box = { left: 100, width: 400 };
  it("is the x of the drop on the timeline's audio, in seconds", () => {
    expect(dropOffset(300, box, 80, null)).toBe(40);
    expect(dropOffset(50, box, 80, null)).toBe(0);
    expect(dropOffset(900, box, 80, null)).toBe(80);
  });

  it("snaps to the nearest beat when Snap is on", () => {
    // 120 BPM: a beat every 0.5 s; x = 137 is 7.4 s in.
    const bpm = { value: 120, firstBeatSec: 0 };
    expect(dropOffset(137, box, 80, bpm)).toBe(7.5);
  });
});
