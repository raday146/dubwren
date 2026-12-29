/** The patch applier and the user's own bus edits (SPEC §4.8.13), through the document store. */
import { describe, expect, it } from "vitest";

import type {
  AutoMatchRecord,
  HybridBus,
  ProjectDocument,
  Track,
} from "../../../contracts/src/project";
import { DocumentStore } from "../documentStore";
import {
  applyMatch,
  editValues,
  setByMatch,
  setMember,
  setPointer,
} from "./busEdits";

describe("setPointer", () => {
  it("finds a track by its id, and leaves the document it was given alone", () => {
    const doc = { tracks: [{ id: "a", x: 1 }, { id: "b/c" }] };
    expect(setPointer(doc, "/tracks/b~1c/x", 2)).toEqual({
      tracks: [
        { id: "a", x: 1 },
        { id: "b/c", x: 2 },
      ],
    });
    expect(doc.tracks[1]).toEqual({ id: "b/c" });
  });

  it("creates objects and arrays on the way, an integer token being an index", () => {
    expect(setPointer({}, "/align/alternatives/1", 0.3)).toEqual({
      align: { alternatives: [null, 0.3] },
    });
    expect(setPointer({ align: null }, "/align/lagSec", 0)).toEqual({
      align: { lagSec: 0 },
    });
  });

  // The two cases of the engine's own test of `set_pointer`.
  it("ends the array at a null", () => {
    expect(setPointer({ a: [1, 2, 3] }, "/a/1", null)).toEqual({ a: [1] });
    expect(setPointer({ a: [1] }, "/a/2", null)).toEqual({ a: [1] });
  });

  it("writes a null under a name as a value", () => {
    expect(setPointer({ b: { freqHz: 9000 } }, "/b/freqHz", null)).toEqual({
      b: { freqHz: null },
    });
  });

  it("refuses a track the project does not have", () => {
    expect(() => setPointer({ tracks: [] }, "/tracks/gone/x", 1)).toThrow(
      "gone",
    );
  });
});

const BUS: HybridBus = {
  enabled: true,
  members: ["no_drums", "loop"],
  keyTrackId: "loop",
  duckTargetIds: ["no_drums"],
  inserts: {
    loop: {
      bandwidth: { enabled: true, freqHz: null, slope: 24 },
      tone: { enabled: true, lowGainDb: 0, highGainDb: 0 },
      autoGainDb: 0,
      balanceDb: 0,
      sat: { enabled: true, driveDb: 1.5, mixPct: 20 },
    },
  },
  duck: {
    enabled: true,
    depthDb: 1.5,
    crossoverHz: 150,
    releaseMs: 120,
    lookaheadMs: 5,
  },
  room: {
    enabled: false,
    irId: "small-room-a",
    sends: { loop: -18, no_drums: -18 },
    returnDb: 0,
  },
  glue: {
    enabled: false,
    thresholdDb: -18,
    ratio: 2,
    kneeDb: 6,
    attackMs: 20,
    releaseMs: 200,
    makeupDb: 0,
    mixPct: 100,
  },
  touched: [],
  autoMatch: null,
};

const docWith = (bus: Partial<HybridBus> = {}): ProjectDocument =>
  ({
    schemaVersion: 7,
    id: "p",
    updatedAt: "r0",
    hybridBus: { ...BUS, ...bus },
    tracks: [
      { id: "no_drums", offsetSec: 0 },
      {
        id: "loop",
        offsetSec: 0,
        drumLoop: { guideTrackId: "guide", align: null, nudgeMs: 0 },
      } as Partial<Track>,
    ],
  }) as ProjectDocument;

const GLUE = "/hybridBus/glue/thresholdDb";
const GAIN = "/hybridBus/inserts/loop/autoGainDb";
const OFFSET = "/tracks/loop/offsetSec";
const NUDGE = "/tracks/loop/drumLoop/nudgeMs";
const PATCH: AutoMatchRecord["values"] = {
  [OFFSET]: 0.2,
  [NUDGE]: 0,
  "/tracks/loop/drumLoop/align/lagSec": 0.2,
  "/tracks/loop/drumLoop/align/confidence": 0.9,
  "/tracks/loop/drumLoop/align/method": "auto",
  "/tracks/loop/drumLoop/align/alternatives/0": 0.2,
  "/tracks/loop/drumLoop/align/alternatives/1": 0.4,
  "/tracks/loop/drumLoop/align/alternatives/2": null,
  [GAIN]: 3.2,
  "/hybridBus/glue/enabled": true,
  [GLUE]: -21.4,
};
const RESULT = {
  patch: PATCH,
  record: {
    version: 1,
    ranAt: "2026-12-24T10:00:00.000Z",
    inputsHash: "h1",
    values: PATCH,
    alignment: { offsetSec: 0.2, alternatives: [0.2, 0.4] },
    swing: { grid: "16th", guidePct: 58, loopPct: 50 },
    warnings: [],
  } satisfies AutoMatchRecord,
};

async function opened(doc: ProjectDocument): Promise<DocumentStore> {
  const store = new DocumentStore("p", {
    open: () => Promise.resolve(doc),
    save: () => Promise.resolve({ saved: true, updatedAt: "r1" }),
  });
  await store.load();
  return store;
}
function shown(store: DocumentStore): ProjectDocument {
  const { doc } = store.snapshot();
  if (!doc) throw new Error("no document");
  return doc;
}
function busOf(doc: ProjectDocument): HybridBus {
  if (!doc.hybridBus) throw new Error("no bus");
  return doc.hybridBus;
}

describe("applying an Auto-Match run", () => {
  it("is one undo step, and redo brings all of it back", async () => {
    const started = docWith();
    const store = await opened(started);
    store.edit(applyMatch(started, RESULT));
    const after = shown(store);
    expect(after.tracks[1]).toMatchObject({
      offsetSec: 0.2,
      drumLoop: { align: { lagSec: 0.2, alternatives: [0.2, 0.4] } },
    });
    expect(busOf(after).inserts.loop?.autoGainDb).toBe(3.2);
    expect(busOf(after).autoMatch).toEqual(RESULT.record);
    store.undo();
    expect(shown(store)).toEqual(started);
    expect(store.snapshot().canUndo).toBe(false);
    store.redo();
    expect(shown(store)).toEqual(after);
  });

  it("takes what a reset wrote out of `touched`, and nothing else", () => {
    const started = docWith({ touched: [GLUE, "/hybridBus/glue/ratio"] });
    const after = applyMatch(started, RESULT)(started);
    const bus = busOf(after);
    expect(bus.glue.thresholdDb).toBe(-21.4);
    expect(bus.touched).toEqual(["/hybridBus/glue/ratio"]);
    expect(setByMatch(after, GLUE)).toBe(true);
  });

  it("keeps what the user edited while it ran, and does not claim it", () => {
    const started = docWith();
    const now = editValues({ [GLUE]: -10 })(started);
    const bus = busOf(applyMatch(started, RESULT)(now));
    expect(bus.glue.thresholdDb).toBe(-10);
    expect(bus.touched).toEqual([GLUE]);
    expect(bus.autoMatch?.values).not.toHaveProperty([GLUE]);
    expect(bus.inserts.loop?.autoGainDb).toBe(3.2);
  });

  it("keeps an edit made during a reset of a value that was the user's already", () => {
    const started = docWith({ touched: [GLUE] });
    const now = editValues({ [GLUE]: -10 })(started);
    const bus = busOf(applyMatch(started, RESULT)(now));
    expect(bus.glue.thresholdDb).toBe(-10);
    expect(bus.touched).toEqual([GLUE]);
  });

  it("leaves the whole placement alone when the loop was nudged or moved while it ran", () => {
    const started = docWith();
    for (const values of [{ [NUDGE]: 5 }, { [OFFSET]: 0.7 }]) {
      const now = editValues(values)(started);
      const after = applyMatch(started, RESULT)(now);
      expect(after.tracks).toEqual(now.tracks);
      expect(busOf(after).glue.thresholdDb).toBe(-21.4);
    }
  });

  it("changes nothing when the loop it matched is gone or is another one", () => {
    const started = docWith();
    const other = docWith({ keyTrackId: null });
    expect(applyMatch(started, RESULT)(other)).toBe(other);
    const none = { ...started, hybridBus: null };
    expect(applyMatch(started, RESULT)(none)).toBe(none);
  });
});

describe("a user's edit of a bus value", () => {
  it("lands in `touched` once, in the same undo step, and ends the ✦", async () => {
    const started = docWith();
    const matched = applyMatch(started, RESULT)(started);
    expect(setByMatch(matched, GAIN)).toBe(true);
    const store = await opened(matched);
    store.edit(editValues({ [GAIN]: 1 }));
    store.edit(editValues({ [GAIN]: 2 }));
    expect(busOf(shown(store)).touched).toEqual([GAIN]);
    expect(setByMatch(shown(store), GAIN)).toBe(false);
    store.undo();
    store.undo();
    expect(setByMatch(shown(store), GAIN)).toBe(true);
  });

  it("changes one member's route, whatever the others are by then", () => {
    const loaded = docWith({ members: ["no_drums", "loop", "new"] });
    const bus = busOf(setMember("no_drums", false)(loaded));
    expect(bus.members).toEqual(["loop", "new"]);
    expect(bus.touched).toEqual(["/hybridBus/members"]);
  });

  it("does nothing to a project without a bus", () => {
    const none = { ...docWith(), hybridBus: null };
    expect(editValues({ [GAIN]: 1 })(none)).toBe(none);
  });
});
