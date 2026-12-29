/** The Drum Loop slot on the Mix screen: `Guide | Loop` is a listening switch, never a document edit. */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type {
  DrumLoop,
  ProjectDocument,
  Track,
} from "../../../contracts/src/project";
import Mix from "../mix/Mix";
import { resetMonitor } from "../mix/monitorPreference";
import { contexts, FakeContext } from "../prep/fakeAudio";
import { row, wav } from "../prep/playbackHelpers";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  convertFileSrc: (path: string) => `asset://${path}`,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: () => Promise.resolve(() => undefined),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
// The gates the mix graph was last told: what is heard, which the document does not have to say.
const heard = vi.hoisted(() => ({
  tracks: [] as { id: string; mute: boolean }[],
}));
vi.mock("../mix/graph", async (original) => {
  const real = await original<typeof import("../mix/graph")>();
  return {
    ...real,
    buildMixGraph: (...args: Parameters<typeof real.buildMixGraph>) => {
      const graph = real.buildMixGraph(...args);
      return {
        ...graph,
        update: (...next: Parameters<typeof graph.update>) => {
          heard.tracks = next[0];
          graph.update(...next);
        },
      };
    },
  };
});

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

const LOOP: DrumLoop = {
  guideTrackId: "drums.guide",
  align: { lagSec: 0.2, confidence: 0.9, method: "auto", alternatives: [0.2] },
  nudgeMs: 0,
  seam: { mode: "fade", samples: 220 },
};

let disk: ProjectDocument;
let revision = 0;

beforeEach(() => {
  resetMonitor();
  contexts.length = 0;
  revision = 0;
  disk = {
    schemaVersion: 7,
    id: "p",
    bpm: { value: 92, source: "user", firstBeatSec: 0 },
    source: { durationSec: 10 },
    tracks: [
      track("no_drums"),
      track("drums.guide", { mute: true }),
      track("loop", {
        kind: "aux",
        name: "break_92bpm",
        file: "layers/loop.wav",
        trimDb: -6,
        offsetSec: 0.2,
        loop: { enabled: true },
        drumLoop: LOOP,
      }),
    ],
    updatedAt: "r0",
  } as ProjectDocument;
  vi.stubGlobal("AudioContext", FakeContext);
  vi.stubGlobal("fetch", () =>
    Promise.resolve({
      ok: true,
      status: 206,
      arrayBuffer: () => Promise.resolve(wav()),
    }),
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    fillRect: vi.fn(),
    clearRect: vi.fn(),
    fillStyle: "",
  } as unknown as CanvasRenderingContext2D);
  invoke.mockReset();
  invoke.mockImplementation((command: string, args: unknown) => {
    switch (command) {
      case "project_open":
        return Promise.resolve(disk);
      case "project_save":
        disk = (args as { doc: ProjectDocument }).doc;
        return Promise.resolve({
          saved: true,
          updatedAt: `r${String(++revision)}`,
        });
      case "prep_tracks":
        return Promise.resolve([
          row("no_drums"),
          {
            ...row("drums.guide"),
            name: "drums",
            role: "guide",
            label: "guide",
          },
        ]);
      case "layer_file":
        return Promise.resolve({
          name: "loop",
          wav: "/p/layers/loop.wav",
          channels: 2,
          frames: 88_200,
          sampleRate: 44_100,
          peaks: [],
        });
      case "layer_build_loop":
        return Promise.resolve({
          loopFile: "/p/cache/loops/loop.wav",
          periodSamples: 88_200,
        });
      default:
        return Promise.reject(new Error(command));
    }
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const settle = (): Promise<void> =>
  act(() => new Promise<void>((done) => setTimeout(done, 20)));
const saved = (id: string): Track =>
  disk.tracks.find((t) => t.id === id) as Track;

async function mounted(): Promise<HTMLElement> {
  render(<Mix projectId="p" coreWrites={0} />);
  fireEvent.click(
    await screen.findByRole("button", { name: "Adjust New drums" }),
  );
  const slot = screen.getByRole("region", { name: "New drums controls" });
  await settle();
  return slot;
}

it("shows the slot on Mix, hearing the loop while the guide is muted", async () => {
  const slot = await mounted();
  expect(slot).toHaveTextContent("break_92bpm");
  expect(slot).toHaveTextContent("Locked · 90%");
  expect(within(slot).getByRole("radio", { name: "Loop" })).toBeChecked();
});

const gate = (id: string): boolean | undefined =>
  heard.tracks.find((t) => t.id === id)?.mute;

it("switches to the guide at the gates only: nothing is saved, the mute flags stay, and there is no undo step", async () => {
  const slot = await mounted();
  expect([gate("drums.guide"), gate("loop")]).toEqual([true, false]);
  invoke.mockClear();
  fireEvent.click(within(slot).getByRole("radio", { name: "Guide" }));
  await settle();
  expect(within(slot).getByRole("radio", { name: "Guide" })).toBeChecked();
  expect([gate("drums.guide"), gate("loop")]).toEqual([false, true]);
  expect(invoke).not.toHaveBeenCalledWith("project_save", expect.anything());
  expect(saved("drums.guide").mute).toBe(true);
  expect(saved("loop").mute).toBe(false);

  // ⌘Z has nothing of the switch to undo.
  fireEvent.keyDown(window, { key: "z", code: "KeyZ", metaKey: true });
  await settle();
  expect(within(slot).getByRole("radio", { name: "Guide" })).toBeChecked();
  expect(invoke).not.toHaveBeenCalledWith("project_save", expect.anything());
});

it("dims the row that is not heard, whichever way it is silenced", async () => {
  const slot = await mounted();
  const row = (name: string): HTMLElement =>
    screen.getByRole("listitem", { name: `${name} timeline row` });
  expect(row("Old drums")).toHaveTextContent("Guide, silent");
  expect(row("Old drums")).toHaveAttribute("data-silent", "mute");
  expect(row("New drums")).not.toHaveAttribute("data-silent");
  fireEvent.click(within(slot).getByRole("radio", { name: "Guide" }));
  expect(row("Old drums")).not.toHaveAttribute("data-silent");
  expect(row("Old drums")).not.toHaveTextContent("silent");
  expect(row("New drums")).toHaveTextContent("Silent, Guide is on");
  fireEvent.click(within(slot).getByRole("radio", { name: "Loop" }));
  fireEvent.click(screen.getByRole("button", { name: "Solo Old drums" }));
  await settle();
  expect(row("Old drums")).not.toHaveAttribute("data-silent");
  expect(row("New drums")).toHaveTextContent("Silenced by solo");
});

it("starts on what the document's mutes say again when the screen is opened again", async () => {
  const slot = await mounted();
  fireEvent.click(within(slot).getByRole("radio", { name: "Guide" }));
  await settle();
  cleanup();
  const again = await mounted();
  expect(within(again).getByRole("radio", { name: "Loop" })).toBeChecked();
  expect([gate("drums.guide"), gate("loop")]).toEqual([true, false]);
});

it("hands the two tracks back to the document when one of their own Mute buttons is used", async () => {
  const slot = await mounted();
  fireEvent.click(within(slot).getByRole("radio", { name: "Guide" }));
  await settle();
  expect([gate("drums.guide"), gate("loop")]).toEqual([false, true]);
  fireEvent.click(screen.getByRole("button", { name: "Mute New drums" }));
  await settle();
  // The listening switch is over: both tracks are as the document has them, with the loop
  // now muted by the user and the guide still muted.
  expect([gate("drums.guide"), gate("loop")]).toEqual([true, true]);
});

it("does not play a source or restart a voice when switching during playback", async () => {
  const slot = await mounted();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
  });
  await settle();
  const ctx = contexts[0];
  const sources = ctx?.sources.slice() ?? [];
  const starts = sources.map((s) => s.start.mock.calls.length);
  fireEvent.click(within(slot).getByRole("radio", { name: "Guide" }));
  await settle();
  expect(ctx?.sources).toEqual(sources);
  expect(sources.map((s) => s.start.mock.calls.length)).toEqual(starts);
});

it("has no slot in a project without a drums guide: there is nothing to align against", async () => {
  disk = { ...disk, tracks: [track("no_drums")] };
  invoke.mockImplementation((command: string) => {
    if (command === "project_open") return Promise.resolve(disk);
    if (command === "prep_tracks") return Promise.resolve([row("no_drums")]);
    return Promise.reject(new Error(command));
  });
  render(<Mix projectId="p" coreWrites={0} />);
  await screen.findByRole("group", { name: "Music" });
  expect(screen.queryByText("New drums")).toBeNull();
});
