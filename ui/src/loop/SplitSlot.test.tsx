/** The Drum Loop slot on the Split screen, under the guide row, with the project's document. */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type {
  DrumLoop,
  ProjectDocument,
  Track,
} from "../../../contracts/src/project";
import { DocumentStore } from "../documentStore";
import { contexts } from "../prep/fakeAudio";
import { context, row, stubAudio } from "../prep/playbackHelpers";
import type { PrepTrack } from "../prep/types";
import { PrimaryScope } from "../primary";
import Split from "../Split";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  convertFileSrc: (path: string) => `asset://${path}`,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: () => Promise.resolve(() => undefined),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));

const PROJECT = "/Users/me/Music/Dubwren/Projects/loop-1a2b3c";

const GUIDE: PrepTrack = {
  ...row("drums.guide", true),
  name: "drums",
  role: "guide",
  label: "guide",
};
const ROWS = [row("no_drums"), GUIDE];

function track(id: string, over: Partial<Track> = {}): Track {
  return {
    id,
    kind: "stem",
    name: id,
    file: `stems/${id}.wav`,
    variant: "prepped",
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
  align: {
    lagSec: 0.2,
    confidence: 0.9,
    method: "auto",
    alternatives: [0.2],
  },
  nudgeMs: 0,
  seam: { mode: "fade", samples: 220 },
};

function doc(withLoop: boolean): ProjectDocument {
  const tracks = [track("no_drums"), track("drums.guide", { mute: true })];
  if (withLoop) {
    tracks.push(
      track("loop", {
        kind: "aux",
        name: "break_92bpm",
        file: "layers/loop.wav",
        offsetSec: 0.2,
        loop: { enabled: true },
        drumLoop: LOOP,
      }),
    );
  }
  return {
    schemaVersion: 7,
    bpm: { value: 92, source: "manual", firstBeatSec: 0 },
    tracks,
    updatedAt: "r0",
  } as unknown as ProjectDocument;
}

function loopFile() {
  return {
    name: "loop",
    wav: `${PROJECT}/layers/loop.wav`,
    channels: 2,
    frames: 88_200,
    sampleRate: 44_100,
    peaks: [],
  };
}

const save = vi.fn(() =>
  Promise.resolve({ saved: true as const, updatedAt: "r1" }),
);

function shown(withLoop: boolean): void {
  save.mockClear();
  const store = new DocumentStore("loop-1a2b3c", {
    open: () => Promise.resolve(doc(withLoop)),
    save,
  });
  invoke.mockImplementation((command: string) => {
    switch (command) {
      case "prep_tracks":
        return Promise.resolve(ROWS);
      case "layer_file":
        return Promise.resolve(loopFile());
      case "layer_build_loop":
        return Promise.resolve({
          loopFile: `${PROJECT}/cache/loops/loop.loop.wav`,
          periodSamples: 88_200,
          seamMode: "fade",
        });
      case "prep_list_presets":
        return Promise.resolve([]);
      default:
        return Promise.resolve(undefined);
    }
  });
  render(<Split projectDir={PROJECT} store={store} />, {
    wrapper: PrimaryScope,
  });
}

beforeEach(() => {
  invoke.mockReset();
  stubAudio();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    fillRect: vi.fn(),
    clearRect: vi.fn(),
    fillStyle: "",
  } as unknown as CanvasRenderingContext2D);
});
afterEach(() => {
  vi.unstubAllGlobals();
  contexts.length = 0;
});

it("shows an empty slot under the muted guide when the project has no loop yet", async () => {
  shown(false);
  const slot = await screen.findByRole("listitem", { name: "New drums" });
  expect(slot).toHaveTextContent("Nothing here yet");
  const items = screen.getAllByRole("listitem");
  const guide = screen.getByRole("listitem", { name: "Old drums" });
  expect(items[items.indexOf(guide) + 1]).toBe(slot);
  expect(screen.getByRole("button", { name: "Choose a file" })).toBeEnabled();
});

it("plays the loop with the stems and switches Guide | Loop by the gates", async () => {
  shown(true);
  fireEvent.click(
    await screen.findByRole("button", { name: "Adjust New drums" }),
  );
  const slot = screen.getByRole("region", { name: "New drums controls" });
  await vi.waitFor(() =>
    expect(within(slot).getByRole("radio", { name: "Loop" })).toBeChecked(),
  );
  // Wait for the seam-treated file: the loop is not heard before it is built.
  await vi.waitFor(() =>
    expect(invoke).toHaveBeenCalledWith("layer_build_loop", expect.anything()),
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
  });
  await vi.waitFor(() => expect(context().sources).toHaveLength(3));
  const starts = context().sources.map((s) => s.start.mock.calls.length);

  await act(async () => {
    fireEvent.click(within(slot).getByRole("radio", { name: "Guide" }));
  });
  expect(within(slot).getByRole("radio", { name: "Guide" })).toBeChecked();
  expect(context().sources.map((s) => s.start.mock.calls.length)).toEqual(
    starts,
  );
  // A listening switch: the document is not written, so there is no undo step either.
  await new Promise((done) => setTimeout(done, 700));
  expect(save).not.toHaveBeenCalled();
});
