import { describe, expect, it } from "vitest";

import type {
  DrumLoop,
  ProjectDocument,
  Track,
} from "../../../contracts/src/project";
import {
  abValue,
  alignBadge,
  clampNudge,
  findLoop,
  listenTo,
  moveLoop,
  nudgeStep,
  placementOf,
  slotState,
} from "./drumLoop";

function track(id: string, over: Partial<Track> = {}): Track {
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
    lpf: { enabled: false, freqHz: 20000 },
    mute: false,
    solo: false,
    offsetSec: 0,
    loop: { enabled: false },
    ...over,
  };
}

const LOOP: DrumLoop = {
  guideTrackId: "drums.guide",
  align: null,
  nudgeMs: 0,
  seam: { mode: "fade", samples: 220 },
};

const loopTrack = (drumLoop: Partial<DrumLoop> = {}, over = {}): Track =>
  track("loop", {
    kind: "aux",
    loop: { enabled: true },
    drumLoop: { ...LOOP, ...drumLoop },
    ...over,
  });

const aligned = (confidence: number, over = {}): DrumLoop["align"] => ({
  lagSec: 0.2,
  confidence,
  method: "auto",
  alternatives: [0.2, 0.31, 0.42],
  ...over,
});

describe("moveLoop", () => {
  it("makes the new position the base of the nudge, by hand", () => {
    const track = loopTrack(
      { align: aligned(0.9), nudgeMs: 4 },
      { offsetSec: 0.204 },
    );
    const moved = moveLoop(track, 0.5);
    expect(moved.offsetSec).toBe(0.5);
    expect(moved.drumLoop?.nudgeMs).toBe(0);
    expect(moved.drumLoop?.align).toEqual(
      aligned(0.9, { lagSec: 0.5, method: "manual" }),
    );
    expect(slotState(moved, null)).toBe("aligned");
  });

  it("gives a loop that was never aligned a base too", () => {
    const moved = moveLoop(loopTrack(), 0.5);
    expect(moved.drumLoop?.align).toEqual({
      lagSec: 0.5,
      confidence: 0,
      method: "manual",
      alternatives: [],
    });
  });

  it("only moves a layer that is not the drum loop", () => {
    const rain = track("rain", { kind: "aux" });
    expect(moveLoop(rain, 2)).toEqual({ ...rain, offsetSec: 2 });
  });
});

describe("findLoop", () => {
  it("is the aux track that has a drumLoop, and nothing else", () => {
    const doc = {
      tracks: [track("a"), track("b", { kind: "aux" }), loopTrack()],
    } as ProjectDocument;
    expect(findLoop(doc)?.id).toBe("loop");
    expect(findLoop({ tracks: [track("a")] } as ProjectDocument)).toBeNull();
    expect(findLoop(null)).toBeNull();
  });
});

describe("slotState", () => {
  it("is empty without a loop, and loading while one is being loaded", () => {
    expect(slotState(null, null)).toBe("empty");
    expect(slotState(null, "loading")).toBe("loading");
  });

  it("is loaded until the loop has been aligned", () => {
    expect(slotState(loopTrack(), null)).toBe("loaded");
  });

  it("is aligning while the engine measures, over whatever was there", () => {
    expect(slotState(loopTrack(), "aligning")).toBe("aligning");
    expect(slotState(loopTrack({ align: aligned(0.9) }), "aligning")).toBe(
      "aligning",
    );
  });

  it("is aligned from a confidence of 0.5 up, uncertain below it", () => {
    expect(slotState(loopTrack({ align: aligned(0.5) }), null)).toBe("aligned");
    // An uncertain run leaves the loop where it was: at 0, not at one of the lags.
    const unsure = aligned(0.49, { lagSec: 0 });
    expect(slotState(loopTrack({ align: unsure }), null)).toBe("uncertain");
  });

  it("is aligned again once a lag is picked from the alternatives", () => {
    // The lag the loop is placed at is one of the top-3: the user chose it.
    const picked = aligned(0.3, { lagSec: 0.31 });
    expect(slotState(loopTrack({ align: picked }), null)).toBe("aligned");
    const waiting = aligned(0.3, { lagSec: 0 });
    expect(slotState(loopTrack({ align: waiting }), null)).toBe("uncertain");
  });

  it("is aligned, by hand, after a nudge of a low-confidence run", () => {
    const manual = aligned(0.3, { lagSec: 0, method: "manual" });
    expect(slotState(loopTrack({ align: manual }), null)).toBe("aligned");
  });

  it("stays the user's placement when a later run stored other lags", () => {
    const moved = loopTrack({ align: aligned(0.3, { lagSec: 0.77 }) });
    expect(slotState(moved, null)).toBe("uncertain");
    for (const path of ["offsetSec", "drumLoop/nudgeMs"]) {
      const touched = [`/tracks/${moved.id}/${path}`];
      expect(slotState(moved, null, { touched })).toBe("aligned");
    }
  });

  it("is uncertain after an uncertain Auto-align, until the loop is moved", () => {
    const placed = loopTrack({ align: aligned(0.3, { method: "manual" }) });
    const run = { uncertainAt: placementOf(placed) };
    expect(slotState(placed, null, run)).toBe("uncertain");
    expect(slotState(moveLoop(placed, 0.9), null, run)).toBe("aligned");
  });
});

describe("alignBadge", () => {
  it("reads Locked with the confidence in percent", () => {
    expect(alignBadge(aligned(0.874))).toBe("Locked · 87%");
  });
  it("says a low-confidence pick and a nudge for what they are", () => {
    expect(alignBadge(aligned(0.3, { lagSec: 0.31 }))).toBe("Picked");
    // Also another lag than the one a confident run chose.
    const other = aligned(0.9, { lagSec: 0.31, alternatives: [0.2, 0.31] });
    expect(alignBadge(other)).toBe("Picked");
    expect(alignBadge(aligned(0.9, { method: "manual" }))).toBe("Set by hand");
  });
  it("has none before an alignment", () => {
    expect(alignBadge(null)).toBeNull();
  });
});

describe("nudge", () => {
  it("steps 1 ms, or 10 ms with Shift, and stays within ±50 ms", () => {
    expect(nudgeStep(1, false)).toBe(1);
    expect(nudgeStep(-1, true)).toBe(-10);
    expect(clampNudge(61)).toBe(50);
    expect(clampNudge(-51)).toBe(-50);
    expect(clampNudge(12.4)).toBe(12);
  });
});

describe("A/B", () => {
  const guide = track("drums.guide", { mute: true });
  const doc = (g: Partial<Track>, l: Partial<Track>): Track[] => [
    { ...guide, ...g },
    loopTrack({}, l),
  ];

  it("reads which of the two is audible", () => {
    expect(abValue(true, false)).toBe("loop");
    expect(abValue(false, true)).toBe("guide");
  });

  it("reads neither when both or none are heard, not a guess", () => {
    expect(abValue(false, false)).toBeNull();
    expect(abValue(true, true)).toBeNull();
  });

  it("hears one of the two and nothing else changes, the input left as it was", () => {
    const tracks = [...doc({ mute: true }, { mute: false }), track("other")];
    const out = listenTo(tracks, "drums.guide", "loop", "guide");
    expect(tracks.map((t) => t.mute)).toEqual([true, false, false]);
    expect(out.map((t) => [t.id, t.mute])).toEqual([
      ["drums.guide", false],
      ["loop", true],
      ["other", false],
    ]);
    expect(out[2]).toBe(tracks[2]);
  });
});
