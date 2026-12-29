import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HybridBus } from "../../../contracts/src/project";
import { Glue, GLUE_DOWN } from "./glue";
import { HybridRouting } from "./hybridBus";

// A build without `just build-wasm`: the kernels are not there.
vi.mock("virtual:dsp-kernels", () => ({ default: null }));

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
  room: { enabled: false, irId: "small-room-a", sends: {}, returnDb: 0 },
  glue: {
    enabled: true,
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

const param = {
  value: 0,
  cancelScheduledValues: () => undefined,
  setValueAtTime: () => undefined,
  linearRampToValueAtTime: () => undefined,
};

/** An audio node that does nothing; `port.onmessage` is where a worklet's message arrives. */
class FakeNode {
  port: { onmessage: ((e: { data: unknown }) => void) | null } = {
    onmessage: null,
  };
  parameters = { get: () => param };
  gain = param;
  delayTime = param;
  connect = (): void => undefined;
  disconnect = (): void => undefined;
}

const ctx = {
  sampleRate: 44100,
  currentTime: 0,
  createGain: () => new FakeNode(),
  createDelay: () => new FakeNode(),
} as unknown as BaseAudioContext;

beforeEach(() => {
  vi.stubGlobal("AudioWorkletNode", FakeNode);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("tells the user when the glue's kernel fails to load, and why", () => {
  const onError = vi.fn();
  const glue = new Glue(ctx, new Uint8Array(), onError);
  const message = { data: { error: "CompileError: wasm blocked" } };
  glue.node.port.onmessage?.(message as MessageEvent);
  expect(onError).toHaveBeenCalledOnce();
  expect(onError.mock.calls[0]?.[0]).toBe(
    `${GLUE_DOWN} CompileError: wasm blocked`,
  );
});

it("says nothing when the kernel loads", () => {
  const onError = vi.fn();
  const glue = new Glue(ctx, new Uint8Array(), onError);
  glue.node.port.onmessage?.({ data: { exports: ["glue_new"] } } as never);
  expect(onError).not.toHaveBeenCalled();
});

it("tells the user when the bus has no glue kernel to build (no WASM)", () => {
  const onError = vi.fn();
  new HybridRouting(ctx, new FakeNode() as never, [], onError).set(
    bus,
    true,
    true,
  );
  expect(onError).toHaveBeenCalledOnce();
  expect(onError.mock.calls[0]?.[0]).toContain(GLUE_DOWN);
});
