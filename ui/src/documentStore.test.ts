import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { DocumentStore, type DocumentIo } from "./documentStore";
import type {
  DrumLoop,
  HybridBus,
  ProjectDocument,
  Track,
} from "../../contracts/src/project";

function document(updatedAt = "r0"): ProjectDocument {
  return {
    schemaVersion: 7,
    id: "p",
    name: "P",
    sampleRate: 44100,
    bpm: { value: 84, source: "estimated", firstBeatSec: 0 },
    source: {
      path: "source/original.wav",
      sha256: "a",
      durationSec: 1,
      lufsI: null,
    },
    separation: null,
    prep: null,
    hybridBus: null,
    sections: [],
    view: {
      grid: { mode: "bars", bars: 8, seconds: 10 },
      showLoudnessLane: false,
    },
    tracks: [],
    master: null,
    export: { title: "", artist: "" },
    updatedAt,
  };
}

/** The core: keeps one document and refuses a save based on an old revision. */
function core() {
  let disk = document();
  let revision = 0;
  const saves: ProjectDocument[] = [];
  const io: DocumentIo = {
    open: () => Promise.resolve(disk),
    save: (doc) => {
      if (doc.updatedAt !== disk.updatedAt) {
        return Promise.resolve({ saved: false, doc: disk });
      }
      disk = { ...doc, updatedAt: `r${String(++revision)}` };
      saves.push(disk);
      return Promise.resolve({ saved: true, updatedAt: disk.updatedAt });
    },
  };
  return {
    io,
    saves,
    disk: () => disk,
    /** A change the UI did not make, such as a prep run or a new tempo. */
    write: (change: Partial<ProjectDocument>) => {
      disk = { ...disk, ...change, updatedAt: `r${String(++revision)}` };
    },
  };
}

const lane = (on: boolean) => (doc: ProjectDocument) => ({
  ...doc,
  view: { ...doc.view, showLoudnessLane: on },
});
const bars = (n: 1 | 2 | 4) => (doc: ProjectDocument) => ({
  ...doc,
  view: { ...doc.view, grid: { ...doc.view.grid, bars: n } },
});

async function opened(backend = core()) {
  const store = new DocumentStore("p", backend.io);
  await store.load();
  return { store, backend };
}

const settle = () => vi.advanceTimersByTimeAsync(500);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it("saves once, 500 ms after the last of a burst of edits", async () => {
  const { store, backend } = await opened();
  store.edit(lane(true));
  await vi.advanceTimersByTimeAsync(400);
  store.edit(bars(2));
  await vi.advanceTimersByTimeAsync(400);
  expect(backend.saves).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(100);
  expect(backend.saves).toHaveLength(1);
  expect(backend.disk().view).toEqual(store.snapshot().doc?.view);
});

it("saves at once when flushed, and not at all when nothing changed", async () => {
  const { store, backend } = await opened();
  await store.flush();
  expect(backend.saves).toHaveLength(0);
  store.edit(lane(true));
  await store.flush();
  expect(backend.saves).toHaveLength(1);
});

it("undoes and redoes whole documents, and saves what it shows", async () => {
  const { store, backend } = await opened();
  store.edit(lane(true));
  store.edit(bars(2));
  await settle();

  store.undo();
  store.undo();
  await settle();
  expect(backend.disk().view).toEqual(document().view);
  expect(store.snapshot()).toMatchObject({ canUndo: false, canRedo: true });

  store.redo();
  await settle();
  expect(backend.disk().view.showLoudnessLane).toBe(true);
  expect(backend.disk().view.grid.bars).toBe(8);

  store.edit(bars(4));
  expect(store.snapshot().canRedo).toBe(false);
});

it("replays unsaved edits on what was written meanwhile, and forgets the history", async () => {
  const { store, backend } = await opened();
  store.edit(lane(true));
  await settle();
  backend.write({ name: "Renamed by the core" });

  store.edit(bars(2));
  await settle();

  expect(backend.disk().name).toBe("Renamed by the core");
  expect(backend.disk().view.showLoudnessLane).toBe(true);
  expect(backend.disk().view.grid.bars).toBe(2);
  expect(store.snapshot()).toMatchObject({ canUndo: false, canRedo: false });
});

it("does not replay an edit that was undone before it was saved", async () => {
  const { store, backend } = await opened();
  store.edit(lane(true));
  store.undo();
  backend.write({ name: "Renamed" });
  await settle();
  expect(backend.disk().view.showLoudnessLane).toBe(false);
});

it("keeps an edit made while a save is on its way", async () => {
  const backend = core();
  const { save } = backend.io;
  let release = (): void => undefined;
  backend.io.save = (doc) =>
    new Promise((resolve) => {
      release = () => {
        resolve(save(doc));
      };
    });
  const { store } = await opened(backend);

  store.edit(lane(true));
  await settle();
  store.edit(bars(2));
  release();
  await settle();
  release();
  await settle();

  expect(backend.disk().view.showLoudnessLane).toBe(true);
  expect(backend.disk().view.grid.bars).toBe(2);
});

it("says when a save fails, and saves the edit on the next try", async () => {
  const backend = core();
  const { save } = backend.io;
  backend.io.save = () => Promise.reject(new Error("disk full"));
  const { store } = await opened(backend);

  store.edit(lane(true));
  await settle();
  expect(store.snapshot().error).toContain("disk full");

  backend.io.save = save;
  await store.flush();
  expect(store.snapshot().error).toBeNull();
  expect(backend.disk().view.showLoudnessLane).toBe(true);
});

it("tries a failed save again by itself", async () => {
  const backend = core();
  const { save } = backend.io;
  backend.io.save = () => Promise.reject(new Error("disk full"));
  const { store } = await opened(backend);
  store.edit(lane(true));
  await settle();

  backend.io.save = save;
  await vi.advanceTimersByTimeAsync(5000);

  expect(backend.disk().view.showLoudnessLane).toBe(true);
  expect(store.snapshot().error).toBeNull();
});

it("refuses a value that JSON cannot carry, so it never reaches the file", async () => {
  const { store, backend } = await opened();
  store.edit((doc) => ({ ...doc, bpm: { ...doc.bpm, firstBeatSec: NaN } }));
  await settle();
  expect(backend.saves).toHaveLength(0);
  expect(store.snapshot().doc?.bpm.firstBeatSec).toBe(0);
  expect(store.snapshot().error).not.toBeNull();
});

it("refuses a document from a newer app", async () => {
  const backend = core();
  backend.write({ schemaVersion: 8 as 7 });
  const { store } = await opened(backend);
  expect(store.snapshot().doc).toBeNull();
  expect(store.snapshot().error).toContain("newer");
});

it("shows what was written meanwhile when loaded again", async () => {
  const { store, backend } = await opened();
  store.edit(lane(true));
  backend.write({ name: "After a prep run" });
  await store.load();
  expect(store.snapshot().doc?.name).toBe("After a prep run");
  expect(store.snapshot().doc?.view.showLoudnessLane).toBe(true);
});

it("replays a redone edit, not the document it redid, on what was written meanwhile", async () => {
  const { store, backend } = await opened();
  store.edit(lane(true));
  store.undo();
  await settle();
  store.redo();
  backend.write({ name: "Renamed" });
  await settle();

  expect(backend.disk().name).toBe("Renamed");
  expect(backend.disk().view.showLoudnessLane).toBe(true);
});

const bus: HybridBus = {
  enabled: true,
  members: ["loop"],
  keyTrackId: "loop",
  duckTargetIds: [],
  inserts: { loop: { sat: { enabled: true, driveDb: 1.5, mixPct: 20 } } },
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
    sends: { loop: null },
    returnDb: 0,
  },
  glue: {
    enabled: false,
    thresholdDb: -18,
    ratio: 2,
    kneeDb: 6,
    attackMs: 20,
    releaseMs: 200,
    makeupDb: 1.5,
    mixPct: 100,
  },
  touched: [],
  autoMatch: null,
};
const drumLoop: DrumLoop = {
  guideTrackId: "drums",
  align: null,
  nudgeMs: 0,
  seam: { mode: "fade", samples: 220 },
};
const loopTrack = { id: "loop", kind: "aux", drumLoop } as Track;

const withBus = (doc: ProjectDocument): ProjectDocument => ({
  ...doc,
  hybridBus: bus,
  tracks: [loopTrack],
});
const ratio = (value: number) => (doc: ProjectDocument) => ({
  ...doc,
  hybridBus: doc.hybridBus && {
    ...doc.hybridBus,
    glue: { ...doc.hybridBus.glue, ratio: value },
    touched: ["/hybridBus/glue/ratio"],
  },
});
const nudge = (ms: number) => (doc: ProjectDocument) => ({
  ...doc,
  tracks: doc.tracks.map((t) =>
    t.drumLoop ? { ...t, drumLoop: { ...t.drumLoop, nudgeMs: ms } } : t,
  ),
});

it("saves and reloads hybridBus and drumLoop whole", async () => {
  const { store, backend } = await opened();
  store.edit(withBus);
  store.edit(ratio(3));
  store.edit(nudge(-12));
  await settle();
  expect(backend.disk().hybridBus?.glue.ratio).toBe(3);
  expect(backend.disk().tracks[0]?.drumLoop?.nudgeMs).toBe(-12);

  const again = new DocumentStore("p", backend.io);
  await again.load();
  expect(again.snapshot().doc?.hybridBus).toEqual(backend.disk().hybridBus);
  expect(again.snapshot().doc?.tracks).toEqual(backend.disk().tracks);
});

it("undoes and redoes a bus edit and a drum loop nudge, touched included", async () => {
  const { store } = await opened();
  store.edit(withBus);
  store.edit(ratio(3));
  store.edit(nudge(7));
  store.undo();
  expect(store.snapshot().doc?.tracks[0]?.drumLoop?.nudgeMs).toBe(0);
  store.undo();
  expect(store.snapshot().doc?.hybridBus?.glue.ratio).toBe(2);
  expect(store.snapshot().doc?.hybridBus?.touched).toEqual([]);
  store.undo();
  expect(store.snapshot().doc?.hybridBus).toBeNull();
  expect(store.snapshot().doc?.tracks).toEqual([]);
  store.redo();
  store.redo();
  expect(store.snapshot().doc?.hybridBus?.glue.ratio).toBe(3);
  expect(store.snapshot().doc?.hybridBus?.touched).toEqual([
    "/hybridBus/glue/ratio",
  ]);
});

it("keeps a document without a bus as it was: a null bus survives edits and undo", async () => {
  const { store, backend } = await opened();
  store.edit(lane(true));
  await settle();
  store.undo();
  await settle();
  expect(store.snapshot().doc?.hybridBus).toBeNull();
  expect(backend.disk().hybridBus).toBeNull();
});

it("takes a document the core wrote as one undo step that keeps the history before it", async () => {
  const { store, backend } = await opened();
  store.edit(lane(true));
  await settle();
  store.expectCoreWrite();
  backend.write({ name: "Loaded a loop" });

  await store.load();
  expect(store.snapshot().doc?.name).toBe("Loaded a loop");
  expect(store.snapshot().canUndo).toBe(true);

  store.undo();
  expect(store.snapshot().doc?.name).toBe("P");
  expect(store.snapshot().doc?.view.showLoudnessLane).toBe(true);
  await settle();
  expect(backend.disk().name).toBe("P");

  store.redo();
  await settle();
  expect(store.snapshot().doc?.name).toBe("Loaded a loop");
  expect(backend.disk().name).toBe("Loaded a loop");
  store.undo();
  store.undo();
  expect(store.snapshot().doc?.view.showLoudnessLane).toBe(false);
});

it("makes one step of a write that two reads see", async () => {
  const { store, backend } = await opened();
  store.expectCoreWrite();
  backend.write({ name: "Aligned" });
  await Promise.all([store.load(), store.load()]);
  store.undo();
  expect(store.snapshot().doc?.name).toBe("P");
  expect(store.snapshot().canUndo).toBe(false);
});

it("drops the history for a write nobody expected, and after a cancelled expectation", async () => {
  const { store, backend } = await opened();
  store.edit(lane(true));
  await settle();
  store.expectCoreWrite();
  store.cancelCoreWrite();
  backend.write({ name: "A new tempo" });
  await store.load();
  expect(store.snapshot().canUndo).toBe(false);
});

it("tells the current document without taking a write of the core as its own", async () => {
  const { io, write } = core();
  const store = new DocumentStore("p", io);
  await store.load();
  store.edit(lane(true));
  await store.flush();
  write({ name: "Renamed" });
  expect((await store.current()).name).toBe("Renamed");
  // Only a look: the edit can still be undone.
  expect(store.snapshot().doc?.name).toBe("P");
  expect(store.snapshot().canUndo).toBe(true);
});

it("counts edits that are not saved yet as current, also when they cannot be", async () => {
  const { io, disk } = core();
  const store = new DocumentStore("p", io);
  await store.load();
  store.edit(lane(true));
  expect((await store.current()).view.showLoudnessLane).toBe(true);
  expect(disk().view.showLoudnessLane).toBe(true);

  const save = vi
    .spyOn(io, "save")
    .mockImplementation(() => Promise.reject(new Error("The disk is full.")));
  store.edit(lane(false));
  expect((await store.current()).view.showLoudnessLane).toBe(false);
  // It waits for the next try, not lost.
  save.mockRestore();
  await store.flush();
  expect(disk().view.showLoudnessLane).toBe(false);
});
