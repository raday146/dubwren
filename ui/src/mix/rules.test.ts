/** The mix's rules as plain functions: ranges (contracts), Solo/Mute (§4.4.3), grid, A/B. */
import { describe, expect, it } from "vitest";

import type { Track } from "../../../contracts/src/project";
import { silencedBy } from "../stemPlayer";
import {
  clampTrack,
  matchGain,
  muteClicked,
  nudgeFirstBeat,
  snapToGrid,
  soloClicked,
} from "./rules";

function track(id: string, patch: Partial<Track> = {}): Track {
  return {
    id,
    kind: "stem",
    name: id,
    file: `stems/${id}.wav`,
    variant: "raw",
    color: "stem.drums",
    trimDb: 0,
    faderDb: 0,
    pan: 0,
    hpf: { enabled: false, freqHz: 20 },
    lpf: { enabled: false, freqHz: 20_000 },
    mute: false,
    solo: false,
    offsetSec: 0,
    loop: { enabled: false },
    ...patch,
  };
}

describe("clamping to the spec's ranges", () => {
  it("holds every strip value inside its range", () => {
    const high = clampTrack(
      track("a", {
        trimDb: 40,
        faderDb: 12,
        pan: 3,
        hpf: { enabled: true, freqHz: 9000 },
        lpf: { enabled: true, freqHz: 90_000 },
      }),
    );
    expect(high).toMatchObject({
      trimDb: 12,
      faderDb: 6,
      pan: 1,
      hpf: { enabled: true, freqHz: 2000 },
      lpf: { enabled: true, freqHz: 20_000 },
    });
    const low = clampTrack(
      track("a", {
        trimDb: -200,
        faderDb: -Infinity,
        pan: -3,
        hpf: { enabled: false, freqHz: 1 },
        lpf: { enabled: false, freqHz: 1 },
      }),
    );
    expect(low).toMatchObject({
      trimDb: -60,
      faderDb: null,
      pan: -1,
      hpf: { freqHz: 20 },
      lpf: { freqHz: 200 },
    });
  });

  it("leaves a silent fader silent", () => {
    expect(clampTrack(track("a", { faderDb: null })).faderDb).toBeNull();
  });
});

/** `S` is soloed, `M` muted, `-` neither; one letter per track. */
function states(tracks: Track[]): string {
  return tracks.map((t) => (t.solo ? "S" : t.mute ? "M" : "-")).join("");
}
function rows(of: string): Track[] {
  return [...of].map((s, i) =>
    track(String(i), { solo: s === "S", mute: s === "M" }),
  );
}

describe("the Solo and Mute interaction table (§4.4.3)", () => {
  it.each([
    ["Solo clears every other solo", "-S-", 0, false, "S--"],
    ["Solo on the only soloed stem turns it off", "S--", 0, false, "---"],
    ["Solo on one of several makes it the only one", "SS-", 1, false, "-S-"],
    ["⌘-Solo adds to the set", "S--", 1, true, "SS-"],
    ["⌘-Solo removes from the set", "SS-", 0, true, "-S-"],
    ["Solo on a muted stem clears its mute", "M-M", 0, false, "S-M"],
    ["⌘-Solo on a muted stem clears its mute", "SM-", 1, true, "SS-"],
  ])("%s", (_row, before, at, additive, after) => {
    expect(states(soloClicked(rows(before), String(at), additive))).toBe(after);
  });

  it.each([
    ["Mute on a soloed stem clears its solo and mutes it", "SS-", 0, "MS-"],
    ["Mute mutes", "---", 1, "-M-"],
    ["Mute unmutes", "-M-", 1, "---"],
  ])("%s", (_row, before, at, after) => {
    expect(states(muteClicked(rows(before), String(at)))).toBe(after);
  });

  it("gates by solo first, then mute", () => {
    const names = new Set(["a", "b"]);
    expect(silencedBy("a", true, new Set(["a"]), names)).toBeNull();
    expect(silencedBy("b", false, new Set(["a"]), names)).toBe("solo");
    expect(silencedBy("b", true, new Set(), names)).toBe("mute");
  });
});

describe("the grid", () => {
  // 120 BPM: a beat every 0.5 s, counted from the first beat at 0.2 s.
  const grid = { value: 120, firstBeatSec: 0.2 };

  it("snaps to the nearest beat", () => {
    expect(snapToGrid(1.4, grid)).toBeCloseTo(1.2);
    expect(snapToGrid(1.5, grid)).toBeCloseTo(1.7);
  });

  it("snaps to bars of four beats when asked", () => {
    expect(snapToGrid(3.5, grid, 4)).toBeCloseTo(4.2);
  });

  it("never lands before the start", () => {
    expect(snapToGrid(0.05, { value: 120, firstBeatSec: 0.4 })).toBeCloseTo(
      0.4,
    );
  });

  it("leaves the time alone while there is no tempo", () => {
    expect(snapToGrid(1.4, { value: null, firstBeatSec: 0 })).toBe(1.4);
  });

  it("nudges the first beat by a millisecond, inside the song", () => {
    expect(nudgeFirstBeat(0.2, 1, 10)).toBe(0.201);
    expect(nudgeFirstBeat(0, -1, 10)).toBe(0);
    expect(nudgeFirstBeat(10, 1, 10)).toBe(10);
  });
});

describe("loudness matching for A/B", () => {
  it("turns the louder file down to the quieter one", () => {
    const lufs = { raw: -18, prepped: -12 };
    expect(matchGain(lufs, "prepped")).toBeCloseTo(0.501, 3);
    expect(matchGain(lufs, "raw")).toBe(1);
  });

  it("does nothing while a loudness is missing", () => {
    expect(matchGain({ raw: null, prepped: -12 }, "prepped")).toBe(1);
    expect(matchGain({ raw: -18, prepped: null }, "raw")).toBe(1);
  });
});
