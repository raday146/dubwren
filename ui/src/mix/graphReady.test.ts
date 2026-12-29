import { beforeEach, expect, it, vi } from "vitest";
import type { HybridBus } from "../../../contracts/src/project";

const bus = vi.hoisted(() => ({
  load: null as Promise<void> | null,
  ready: false,
}));

vi.mock("./hybridBus", () => ({
  loadBusWorklet: () =>
    bus.load?.then(() => {
      bus.ready = true;
    }),
  busWorkletReady: () => bus.ready,
  HybridRouting: class {
    set = (): void => undefined;
    route = (): void => undefined;
    latencySec = (): number => 0;
    duckControl = (): undefined => undefined;
  },
}));

import { buildMixGraph } from "./graph";

const node = () => ({ gain: {}, connect: () => undefined });
const ctx = {
  currentTime: 0,
  destination: {},
  createGain: node,
} as unknown as AudioContext;
const wanted = { enabled: true } as HybridBus;

beforeEach(() => {
  bus.load = null;
  bus.ready = false;
});

it("says the bus is ready once its worklets have loaded, not before", async () => {
  let loaded = (): void => undefined;
  bus.load = new Promise<void>((done) => (loaded = done));
  const onReady = vi.fn();
  const graph = buildMixGraph(ctx, [], null, () => undefined, onReady);
  graph.update([], wanted);
  await Promise.resolve();
  expect(onReady).not.toHaveBeenCalled();
  loaded();
  await vi.waitFor(() => expect(onReady).toHaveBeenCalledTimes(1));
});

it("tells the error and not that it is ready when the worklets cannot load", async () => {
  bus.load = Promise.reject(new Error("no worklet"));
  const onError = vi.fn();
  const onReady = vi.fn();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const graph = buildMixGraph(ctx, [], null, onError, onReady);
  graph.update([], wanted);
  await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
  expect(onReady).not.toHaveBeenCalled();
});
