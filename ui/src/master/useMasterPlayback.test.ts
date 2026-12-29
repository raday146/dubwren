/** What the Master screen plays (SPEC §4.7.3), over fake Web Audio and a fake core. */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { ProjectDocument } from "../../../contracts/src/project";
import { DocumentStore } from "../documentStore";
import { BufferCache, type Loader } from "../mix/bufferCache";
import { contexts, FakeGain, type FakeContext } from "../prep/fakeAudio";
import { file, row, stubAudio } from "../prep/playbackHelpers";
import { pick } from "./presets";
import { useMasterPlayback, type ExactPreview } from "./useMasterPlayback";

const invoke = vi.hoisted(() => vi.fn());
const events = vi.hoisted(() => new Map<string, Set<(e: unknown) => void>>());
vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  convertFileSrc: (path: string) => `asset://${path}`,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string, handler: (e: unknown) => void) => {
    const all = events.get(name) ?? new Set();
    events.set(name, all.add(handler));
    return Promise.resolve(() => all.delete(handler));
  },
}));
// The section is tested with real audio (`e2e/master.audio.ts`); here, what it is told.
const section = vi.hoisted(() => ({
  set: vi.fn(),
  show: vi.fn(),
  /** What the live preview's meter hangs off. */
  liveNode: null as unknown,
}));
vi.mock("./section", () => ({
  buildMasterSection: () => ({
    output: new FakeGain(),
    live: (section.liveNode = new FakeGain()),
    exact: new FakeGain(),
    latencySec: 0,
    ...section,
  }),
}));

const SONG_SEC = 120;
let store: DocumentStore;

const preview = (patch: Partial<ExactPreview> = {}): ExactPreview => ({
  path: "/p/cache/master/a.wav",
  startSec: 45,
  durationSec: 30,
  lufsI: -14,
  truePeakDbtp: -1,
  mixLufsI: -20,
  shortTermMaxLufs: -12.1,
  lra: 4.2,
  songMixLufsI: -21,
  renderMs: 5,
  ...patch,
});

beforeEach(() => {
  stubAudio();
  events.clear();
  section.set.mockClear();
  section.show.mockClear();
  let disk = {
    schemaVersion: 7,
    id: "p",
    source: { durationSec: SONG_SEC, lufsI: -15 },
    tracks: ["drums", "bass"].map((id) => ({
      id,
      kind: "stem",
      name: id,
      variant: "raw",
      trimDb: 0,
      faderDb: 0,
      pan: 0,
      hpf: { enabled: false, freqHz: 20 },
      lpf: { enabled: false, freqHz: 20_000 },
      mute: false,
      solo: false,
      offsetSec: 0,
      loop: { enabled: false },
    })),
    hybridBus: null,
    master: null,
    updatedAt: "r0",
  } as unknown as ProjectDocument;
  let revision = 0;
  store = new DocumentStore("p", {
    open: () => Promise.resolve(disk),
    save: (doc) => {
      const updatedAt = `r${String(++revision)}`;
      disk = { ...doc, updatedAt };
      return Promise.resolve({ saved: true, updatedAt });
    },
  });
  invoke.mockReset();
  invoke.mockImplementation((command: string) => {
    if (command === "prep_tracks") {
      const raw = (id: string) => ({
        ...file(id),
        frames: SONG_SEC * 44_100,
      });
      return Promise.resolve(
        ["drums", "bass"].map((id) => ({ ...row(id), raw: raw(id) })),
      );
    }
    if (command === "render_preview") return Promise.resolve({ jobId: "j1" });
    if (command === "job_cancel") return Promise.resolve();
    return Promise.reject(new Error(command));
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const wait = (ms = 20): Promise<void> =>
  act(() => new Promise<void>((done) => setTimeout(done, ms)));
const emit = (name: string, payload: object): Promise<void> =>
  act(async () => {
    events.get(name)?.forEach((handler) => {
      handler({ payload });
    });
  });
const done = (result: ExactPreview): Promise<void> =>
  emit("job://done", { jobId: "j1", result });

async function mounted(audio?: BufferCache) {
  const hook = renderHook(() =>
    useMasterPlayback({ projectId: "p", coreWrites: 0, store, audio }),
  );
  await waitFor(() => {
    expect(hook.result.current.transport.duration).toBe(SONG_SEC);
  });
  await wait();
  return hook;
}
type Hook = Awaited<ReturnType<typeof mounted>>;

const run = (action: () => void): Promise<void> =>
  act(async () => {
    action();
    await Promise.resolve();
  });

/** Makes the exact preview, and waits until it plays. */
async function made(hook: Hook, result = preview()): Promise<void> {
  await run(() => {
    hook.result.current.makeExact();
  });
  await wait();
  await done(result);
  await waitFor(() => {
    expect(hook.result.current.heard).toBe("exact");
  });
}

const context = (): FakeContext => contexts[0] as FakeContext;
const shown = (): unknown[] | undefined => section.show.mock.lastCall;
const edited = (): Promise<void> =>
  run(() => {
    store.edit((d) => ({ ...d, master: pick("vintage", -14) }));
  });

it("starts with the live preview, and says only that it is about as loud", async () => {
  const { result } = await mounted();
  expect(result.current).toMatchObject({
    compare: "mastered",
    heard: "live",
    loudness: "about",
    exact: { kind: "none" },
    marker: { startSec: 45, endSec: 75 },
  });
  await run(() => {
    result.current.setCompare("mix");
  });
  expect(result.current.heard).toBe("mix");
  expect(shown()?.[0]).toBe("mix");
});

it("keeps the marker inside the song", async () => {
  const { result } = await mounted();
  await run(() => {
    result.current.setMarker(500);
  });
  expect(result.current.marker).toEqual({ startSec: 90, endSec: 120 });
  await run(() => {
    result.current.setMarker(-3);
  });
  expect(result.current.marker).toEqual({ startSec: 0, endSec: 30 });
});

it("renders the marked part, shows its progress, and plays it from its start", async () => {
  const hook = await mounted();
  const { result } = hook;
  await run(() => {
    result.current.makeExact();
  });
  await wait();
  expect(invoke).toHaveBeenCalledWith("render_preview", {
    projectId: "p",
    startSec: 45,
    endSec: 75,
  });
  await emit("job://progress", { jobId: "j1", phase: "rendering", pct: 40 });
  expect(result.current.exact).toEqual({ kind: "making", pct: 40 });
  await done(preview());
  await waitFor(() => {
    expect(result.current.heard).toBe("exact");
  });
  expect(result.current.state).toBe("playing");
  expect(result.current.exact.kind).toBe("ready");
  await waitFor(() => {
    expect(context().sources).toHaveLength(3);
  });
  // All from the marker: the tracks at 45 s of the song, the file at its own start.
  const offsets = context().sources.map((s) => s.start.mock.lastCall?.[1]);
  expect(offsets).toEqual([45, 45, 0]);
  expect(context().sources[0]).toMatchObject({ loopStart: 45, loopEnd: 75 });
});

it("plays both sides as loud as the measured quieter one, and says so", async () => {
  const hook = await mounted();
  await made(hook);
  expect(hook.result.current.loudness).toBe("same");
  expect(shown()).toEqual(["exact", -6]);
  await run(() => {
    hook.result.current.setCompare("mix");
  });
  expect(shown()).toEqual(["mix", 0]);
  expect(hook.result.current.loudness).toBe("same");
});

it("matches the live preview with the mix of the same stretch, also after a change", async () => {
  const hook = await mounted();
  await run(() => {
    hook.result.current.toggle();
  });
  await wait();
  const meters = context().meters;
  const live = meters.find((meter) =>
    (section.liveNode as FakeGain).connect.mock.calls.some(
      ([to]) => to === meter,
    ),
  );
  // The mix's meter is the one that was hung just before it (the order of the rack's buses).
  const mix = meters[meters.indexOf(live as (typeof meters)[number]) - 1];
  /** Two seconds of a part in which the mastered song is 6 dB over the mix. */
  const hear = (rms: number): Promise<void> =>
    run(() => {
      for (let i = 0; i < 60; i++) {
        mix?.port.onmessage?.({ data: { peak: rms, rms } });
        live?.port.onmessage?.({ data: { peak: 2 * rms, rms: 2 * rms } });
      }
    });
  await hear(0.2);
  expect(shown()?.[1]).toBeCloseTo(-6.02, 1);
  // A change starts the match again, in a quiet part.
  await edited();
  await hear(0.02);
  expect(shown()?.[1]).toBeCloseTo(-6.02, 1);
});

it("sets the live gain by the measured mix, and after it changed by the source at least", async () => {
  const hook = await mounted();
  const gain = (): unknown => section.set.mock.lastCall?.[1];
  // Nothing heard or measured: the source's -15 LUFS, so 1 dB up to the target and the auto gain.
  const unmeasured = gain() as number;
  await made(hook, preview({ songMixLufsI: -21 }));
  expect(gain()).toBeGreaterThan(unmeasured + 4);
  // The mix is another one now: what was measured of it no longer counts.
  await run(() => {
    store.edit((d) => ({
      ...d,
      tracks: d.tracks.map((t) => ({ ...t, faderDb: -20 })),
    }));
  });
  expect(gain()).toBeCloseTo(unmeasured, 6);
});

it("does not say Same loudness of a part with nothing to measure", async () => {
  const hook = await mounted();
  await made(hook, preview({ lufsI: null }));
  expect(hook.result.current.loudness).toBe("about");
});

it("marks the preview old after a change and plays the live one again; undo brings it back", async () => {
  const hook = await mounted();
  await made(hook);
  await edited();
  expect(hook.result.current).toMatchObject({
    heard: "live",
    loudness: "about",
    exact: { kind: "old" },
    state: "playing",
  });
  expect(context().sources[0]?.loop).toBe(false);
  await run(() => {
    store.undo();
  });
  // It is ready, but does not cut in by itself.
  expect(hook.result.current.exact.kind).toBe("ready");
  expect(hook.result.current.heard).toBe("live");
  await run(() => {
    hook.result.current.playExact();
  });
  await waitFor(() => {
    expect(hook.result.current.heard).toBe("exact");
  });
});

it("is old at once when the song changed while it was made", async () => {
  const hook = await mounted();
  await run(() => {
    hook.result.current.makeExact();
  });
  await wait();
  await edited();
  await done(preview());
  await wait(200);
  expect(hook.result.current).toMatchObject({
    heard: "live",
    exact: { kind: "old" },
    state: "stopped",
  });
});

it("does not start by itself when an undo makes a preview ready that was old when it came", async () => {
  const hook = await mounted();
  await run(() => {
    hook.result.current.makeExact();
  });
  await wait(200);
  await edited();
  await done(preview());
  await wait(200);
  await run(() => {
    store.undo();
  });
  await wait(200);
  expect(hook.result.current).toMatchObject({
    heard: "live",
    exact: { kind: "ready" },
    state: "stopped",
  });
});

it("plays the live preview outside the marked part and the exact one inside", async () => {
  const hook = await mounted();
  await made(hook);
  await run(() => {
    hook.result.current.transport.seek(10);
  });
  expect(hook.result.current.heard).toBe("live");
  await run(() => {
    hook.result.current.transport.seek(50);
  });
  expect(hook.result.current.heard).toBe("exact");
});

it("starts again with the live preview after Stop", async () => {
  const hook = await mounted();
  await made(hook);
  await run(hook.result.current.stop);
  await run(hook.result.current.toggle);
  await wait();
  expect(hook.result.current.heard).toBe("live");
  const [again] = context().sources.slice(-3);
  expect(again?.start.mock.lastCall?.[1]).toBe(0);
  expect(again?.loop).toBe(false);
});

it("cancels the render, on request and when the screen goes", async () => {
  const hook = await mounted();
  const cancels = () =>
    invoke.mock.calls.filter(([command]) => command === "job_cancel");
  for (const end of [hook.result.current.cancelExact, hook.unmount]) {
    await run(() => {
      hook.result.current.makeExact();
    });
    await wait();
    const before = cancels().length;
    await run(end);
    expect(cancels().slice(before)).toEqual([["job_cancel", { jobId: "j1" }]]);
  }
  expect(context().close).toHaveBeenCalled();
});

it("cancels a render that the core had not answered for when the screen went", async () => {
  const hook = await mounted();
  let answer: (reply: object) => void = () => undefined;
  const real = invoke.getMockImplementation() as (c: string) => unknown;
  invoke.mockImplementation((command: string) =>
    command === "render_preview"
      ? new Promise((resolve) => (answer = resolve))
      : real(command),
  );
  await run(() => {
    hook.result.current.makeExact();
  });
  await wait();
  hook.unmount();
  answer({ jobId: "j9" });
  await wait();
  expect(invoke).toHaveBeenCalledWith("job_cancel", { jobId: "j9" });
});

// Each is 11 MB of decoded audio, and every sound that is tried makes another.
it("keeps room for two exact previews, however many are made", async () => {
  const create = vi.fn(
    (numberOfChannels: number, length: number, sampleRate: number) =>
      ({ numberOfChannels, length, sampleRate }) as AudioBuffer,
  );
  const load: Loader = (url, allocate) =>
    Promise.resolve(allocate(2, url.includes("master") ? 30 : 120, 44_100));
  const hook = await mounted(new BufferCache(create, { load }));
  for (const name of ["a", "b", "c", "d"]) {
    await made(hook, preview({ path: `/p/cache/master/${name}.wav` }));
    // What was told to stop has stopped.
    context().sources.forEach((source) => {
      if (source.stop.mock.calls.length > 0) source.onended?.();
    });
  }
  const previews = (): number =>
    create.mock.calls.filter(([, frames]) => frames === 30).length;
  expect(previews()).toBe(2);
});
