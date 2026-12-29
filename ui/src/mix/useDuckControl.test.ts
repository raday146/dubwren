/** The duck's control file in the app (SPEC §4.8.13 step 6): when it is built, and what plays it. */
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type {
  HybridBus,
  ProjectDocument,
  Track,
} from "../../../contracts/src/project";
import type { PlayableStem } from "../stemPlayer";
import { duckStems, useDuckControl } from "./useDuckControl";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  convertFileSrc: (path: string) => `asset://${path}`,
}));

const track = (id: string, patch: Partial<Track> = {}): Track =>
  ({
    id,
    kind: "aux",
    name: id,
    file: `layers/${id}.wav`,
    faderDb: 0,
    offsetSec: 2,
    loop: { enabled: true },
    ...patch,
  }) as Track;

const bus = (patch: Partial<HybridBus> = {}): HybridBus =>
  ({
    enabled: true,
    members: ["no_drums", "kit"],
    keyTrackId: "kit",
    duckTargetIds: ["no_drums"],
    inserts: {},
    duck: {
      enabled: true,
      depthDb: 1.5,
      crossoverHz: 150,
      releaseMs: 120,
      lookaheadMs: 5,
    },
    ...patch,
  }) as HybridBus;

const docOf = (
  hybridBus: HybridBus | null,
  kit: Partial<Track> = {},
): ProjectDocument =>
  ({
    id: "p",
    tracks: [track("no_drums", { kind: "stem" }), track("kit", kit)],
    hybridBus,
  }) as ProjectDocument;

beforeEach(() => {
  invoke.mockReset();
  invoke.mockImplementation((command: string) =>
    command === "hybrid_build_control"
      ? Promise.resolve({
          controlFile: "/p/cache/control/kit-ab.duck.wav",
          periodSamples: 88_200,
        })
      : Promise.reject(new Error(command)),
  );
});
afterEach(cleanup);

const built = () =>
  invoke.mock.calls.filter(([command]) => command === "hybrid_build_control");

it("builds the key track's control file and says where it is", async () => {
  const doc = docOf(bus());
  const { result } = renderHook(() => useDuckControl(doc));
  await waitFor(() => expect(result.current.control).not.toBeNull());
  expect(built()).toEqual([["hybrid_build_control", { doc, trackId: "kit" }]]);
  expect(result.current.control).toMatchObject({
    path: "/p/cache/control/kit-ab.duck.wav",
    periodSec: 2,
  });
});

it("builds it again when the loop region or a duck parameter changes", async () => {
  const { result, rerender } = renderHook(({ doc }) => useDuckControl(doc), {
    initialProps: { doc: docOf(bus()) },
  });
  await waitFor(() => expect(result.current.control).not.toBeNull());
  const next = [
    docOf(bus(), { loop: { enabled: true, startSec: 0.5, endSec: 2.5 } }),
    docOf(bus({ duck: { ...bus().duck, depthDb: 3 } })),
    docOf(bus({ duck: { ...bus().duck, crossoverHz: 200 } })),
    docOf(bus({ duck: { ...bus().duck, releaseMs: 200 } })),
    docOf(bus({ duck: { ...bus().duck, lookaheadMs: 0 } })),
  ];
  for (const [i, doc] of next.entries()) {
    rerender({ doc });
    await waitFor(() => expect(built()).toHaveLength(i + 2));
  }
});

it("does not build again for what is not in the file's hash", async () => {
  const { result, rerender } = renderHook(({ doc }) => useDuckControl(doc), {
    initialProps: { doc: docOf(bus()) },
  });
  await waitFor(() => expect(result.current.control).not.toBeNull());
  rerender({
    doc: docOf(
      bus({ duck: { ...bus().duck, enabled: false }, members: ["kit"] }),
      { faderDb: -6, offsetSec: 5 },
    ),
  });
  await new Promise((done) => setTimeout(done, 10));
  expect(built()).toHaveLength(1);
  expect(result.current.control).not.toBeNull();
});

it.each([
  ["no bus", docOf(null)],
  ["no duck target", docOf(bus({ duckTargetIds: [] }))],
  ["no key track", docOf(bus({ keyTrackId: null }))],
  [
    "a key track that does not loop",
    docOf(bus(), { loop: { enabled: false } }),
  ],
])("builds nothing with %s", async (_, doc) => {
  const { result } = renderHook(() => useDuckControl(doc));
  await new Promise((done) => setTimeout(done, 10));
  expect(built()).toHaveLength(0);
  expect(result.current.control).toBeNull();
});

it("has no file for a change it has not built yet", async () => {
  const { result, rerender } = renderHook(({ doc }) => useDuckControl(doc), {
    initialProps: { doc: docOf(bus()) },
  });
  await waitFor(() => expect(result.current.control).not.toBeNull());
  invoke.mockReturnValue(new Promise(() => undefined));
  rerender({ doc: docOf(bus({ duck: { ...bus().duck, depthDb: 3 } })) });
  expect(result.current.control).toBeNull();
});

it("tells why a file could not be built", async () => {
  invoke.mockRejectedValue("The loop region is too short.");
  const { result } = renderHook(() => useDuckControl(docOf(bus())));
  await waitFor(() =>
    expect(result.current.error).toBe("The loop region is too short."),
  );
  expect(result.current.control).toBeNull();
});

const keyStem: PlayableStem = {
  name: "kit",
  url: "asset:///p/cache/loops/kit.loop.wav",
  muted: false,
  place: { offsetSec: 2, songSec: 10, loopSec: 2, lengthSec: 2 },
};
const control = { key: "k", path: "/p/c.duck.wav", periodSec: 2 };

it("plays the control file for each duck target with the key stem's own place", () => {
  const stems = duckStems(
    keyStem,
    bus({ duckTargetIds: ["no_drums", "bass"] }),
    control,
  );
  expect(stems).toEqual([
    {
      name: "duck:no_drums",
      url: "asset:///p/c.duck.wav",
      muted: false,
      place: keyStem.place,
      duckTarget: "no_drums",
    },
    {
      name: "duck:bass",
      url: "asset:///p/c.duck.wav",
      muted: false,
      place: keyStem.place,
      duckTarget: "bass",
    },
  ]);
});

it("plays no control file for a track that is not the key track, or before it is built", () => {
  expect(duckStems({ ...keyStem, name: "rain" }, bus(), control)).toEqual([]);
  expect(duckStems(keyStem, bus(), null)).toEqual([]);
  expect(duckStems(keyStem, null, control)).toEqual([]);
});
