import { afterEach, expect, it, vi } from "vitest";
import type { HybridBus } from "../../../contracts/src/project";
import { Room } from "./room";

const bus: HybridBus = {
  enabled: true,
  members: [],
  keyTrackId: null,
  duckTargetIds: [],
  inserts: {},
  duck: {
    enabled: false,
    depthDb: 1.5,
    crossoverHz: 150,
    releaseMs: 120,
    lookaheadMs: 5,
  },
  room: { enabled: true, irId: "booth", sends: {}, returnDb: 0 },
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

/** Just enough of a context for `Room` to build its gains: it never gets to a convolver. */
function contextAt(sampleRate: number): BaseAudioContext {
  const gain = (): unknown => ({
    gain: {
      value: 0,
      cancelScheduledValues: () => undefined,
      setValueAtTime: () => undefined,
      linearRampToValueAtTime: () => undefined,
    },
    connect: () => undefined,
  });
  return { sampleRate, currentTime: 0, createGain: gain } as never;
}

afterEach(() => {
  vi.restoreAllMocks();
});

it("says once that a context off the IRs' rate has no room", () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const room = new Room(contextAt(48_000), {
    connect: () => undefined,
  } as never);

  room.apply(bus);
  room.apply(bus);

  expect(error).toHaveBeenCalledTimes(1);
  expect(String(error.mock.calls[0]?.[0])).toContain("48000");
});
