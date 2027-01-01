/** Aux layers on the Mix screen (SPEC §4.4.4, §4.4.6, §5.3, §5.5) over fake Web Audio and core. */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  HybridBus,
  ProjectDocument,
  Track,
} from "../../../contracts/src/project";
import { contexts, FakeContext } from "../prep/fakeAudio";
import { file, row, wav } from "../prep/playbackHelpers";
import Mix from "./Mix";

const invoke = vi.hoisted(() => vi.fn());
const dialog = vi.hoisted(() => vi.fn());
const dragDrop = vi.hoisted(() => ({
  handler: null as null | ((event: { payload: unknown }) => void),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  convertFileSrc: (path: string) => `asset://${path}`,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: () => Promise.resolve(() => undefined),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: dialog }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: (handler: (event: { payload: unknown }) => void) => {
      dragDrop.handler = handler;
      return Promise.resolve(() => {
        dragDrop.handler = null;
      });
    },
  }),
}));

function track(id: string, patch: Partial<Track> = {}): Track {
  return {
    id,
    kind: "stem",
    name: id,
    file: `stems/${id}.wav`,
    variant: "raw",
    color: `stem.${id}`,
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

const layer = (id: string, patch: Partial<Track> = {}): Track =>
  track(id, {
    kind: "aux",
    name: id,
    file: `layers/${id}.wav`,
    color: "stem.aux",
    trimDb: -28,
    ...patch,
  });

let disk: ProjectDocument;
let revision = 0;
const fetched: string[] = [];

const layerFile = (id: string, seconds = 4) => ({
  ...file(id),
  wav: `/p/layers/${id}.wav`,
  frames: seconds * 44_100,
});

beforeEach(() => {
  contexts.length = 0;
  fetched.length = 0;
  revision = 0;
  dragDrop.handler = null;
  dialog.mockReset();
  disk = {
    schemaVersion: 7,
    id: "p",
    bpm: { value: 120, source: "user", firstBeatSec: 0 },
    source: { durationSec: 10 },
    tracks: [track("drums"), track("bass")],
    updatedAt: "r0",
  } as ProjectDocument;
  vi.stubGlobal("AudioContext", FakeContext);
  vi.stubGlobal("fetch", (url: string) => {
    fetched.push(url);
    return Promise.resolve({
      ok: true,
      status: 206,
      arrayBuffer: () => Promise.resolve(wav()),
    });
  });
  // The timeline's audio column: 400 px wide from x = 100.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
    left: 100,
    right: 500,
    width: 400,
    top: 0,
    bottom: 1000,
    height: 1000,
    x: 100,
    y: 0,
  } as DOMRect);
  invoke.mockReset();
  invoke.mockImplementation(
    (command: string, args: Record<string, unknown>) => {
      switch (command) {
        case "project_open":
          return Promise.resolve(disk);
        case "project_save":
          disk = args.doc as ProjectDocument;
          return Promise.resolve({ saved: true, updatedAt: `r${++revision}` });
        case "prep_tracks":
          return Promise.resolve(
            ["drums", "bass"].map((id) => ({
              ...row(id),
              lufsI: { raw: null, prepped: null },
            })),
          );
        case "layer_file":
          return Promise.resolve(layerFile(args.name as string));
        case "layer_import":
          return Promise.resolve({
            id: "aux-1a2b3c",
            name: "break_90bpm",
            file: "layers/aux-1a2b3c.wav",
            trackFile: layerFile("break_90bpm"),
            warnings: [],
          });
        case "layer_build_loop":
          return Promise.resolve({
            loopFile: "/p/cache/loops/kit-0123.loop.wav",
            periodSamples: 88_200,
            seamMode: "crossfade",
          });
        case "hybrid_build_control":
          return Promise.resolve({
            controlFile: "/p/cache/control/kit-4567.duck.wav",
            periodSamples: 88_200,
          });
      }
      return Promise.reject(new Error(command));
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const settle = (): Promise<void> =>
  act(() => new Promise<void>((done) => setTimeout(done, 20)));

async function mounted(): Promise<void> {
  render(<Mix projectId="p" coreWrites={0} />);
  await screen.findByRole("group", { name: "Drums" });
  await settle();
}

const saved = (id: string): Track =>
  disk.tracks.find((t) => t.id === id) as Track;
const autosaved = (check: () => void): Promise<unknown> =>
  vi.waitFor(check, { timeout: 2000 });

async function drop(path: string, x: number): Promise<void> {
  await vi.waitFor(() => expect(dragDrop.handler).not.toBeNull());
  await act(async () => {
    dragDrop.handler?.({
      payload: { type: "drop", paths: [path], position: { x, y: 50 } },
    });
  });
  await settle();
}

/** Opens an added sound's "Adjust". */
async function adjust(name: string): Promise<HTMLElement> {
  fireEvent.click(
    await screen.findByRole("button", { name: `Adjust ${name}` }),
  );
  return screen.getByRole("group", { name: `${name} controls` });
}

describe("added sounds", () => {
  it("are asked for on a row of their own: no library, no search, no categories", async () => {
    await mounted();
    expect(screen.getByRole("button", { name: /Add a sound/ })).toBeVisible();
    expect(
      screen.getByText("or drop a file anywhere on the timeline"),
    ).toBeVisible();
    expect(screen.queryByRole("region", { name: "Layers" })).toBeNull();
    expect(screen.queryByRole("searchbox")).toBeNull();
  });

  it("have a row each, with their waveform and their fields behind Adjust", async () => {
    disk.tracks.push(layer("rain"));
    await mounted();
    const sound = await screen.findByRole("listitem", {
      name: "rain timeline row",
    });
    expect(sound).toHaveTextContent("Added sound");
    expect(
      invoke.mock.calls.find(([c]) => c === "layer_file")?.[1],
    ).toMatchObject({ projectId: "p", file: "layers/rain.wav" });
    expect(
      screen.queryByRole("textbox", { name: "rain offset (s)" }),
    ).toBeNull();
    const panel = await adjust("rain");
    expect(sound).toContainElement(panel);
    expect(
      screen.getByRole("textbox", { name: "rain offset (s)" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Adjust rain" }));
    expect(screen.queryByRole("group", { name: "rain controls" })).toBeNull();
  });

  it("gives a layer a channel strip without the Raw/Prep switch", async () => {
    disk.tracks.push(layer("rain"));
    await mounted();
    const strip = within(await screen.findByRole("group", { name: "rain" }));
    fireEvent.click(strip.getByRole("button", { name: "More for rain" }));
    expect(strip.getByRole("slider", { name: "rain trim" })).toHaveAttribute(
      "aria-valuenow",
      "-28",
    );
    expect(strip.getByRole("button", { name: "Low cut off" })).toBeVisible();
    expect(strip.queryByRole("radio", { name: "Raw" })).toBeNull();
  });
});

describe("the repeats of a loop on the timeline", () => {
  // The song is 10 s long, the layer's file 4 s.
  const kit = (offsetSec: number, enabled = true): Track =>
    layer("kit", { offsetSec, loop: { enabled } });
  const repeats = (name = "kit"): HTMLElement | null =>
    screen.queryByRole("img", { name: `${name} repeats waveform` });

  it("follow an added sound's clip, and have no handle of their own", async () => {
    disk.tracks.push(kit(1));
    await mounted();
    const drawn = repeats()?.closest<HTMLElement>(".loop-repeats");
    // From 5 s on; the row cuts it at the end of the song.
    expect(drawn?.style.left).toBe("50%");
    expect(drawn?.style.width).toBe("60%");
    expect(screen.getAllByRole("slider", { name: "kit offset" })).toHaveLength(
      1,
    );
    expect(drawn?.querySelector('[role="slider"]')).toBeNull();
  });

  it("follow the drum loop's clip", async () => {
    disk.tracks.push({
      ...kit(1),
      drumLoop: { align: null, nudgeMs: 0 },
    } as Track);
    await mounted();
    expect(repeats("New drums")).toBeVisible();
  });

  it.each([
    ["Loop is off", kit(1, false)],
    ["the clip reaches the end of the song", kit(6)],
  ])("are not there while %s", async (_, track) => {
    disk.tracks.push(track);
    await mounted();
    expect(screen.getByRole("img", { name: "kit waveform" })).toBeVisible();
    expect(repeats()).toBeNull();
  });
});

describe("adding a layer", () => {
  it("by dropping audio on the timeline, at the drop position", async () => {
    await mounted();
    // x = 300 is half way along the 10 s song.
    await drop("/music/break_90bpm.wav", 300);
    expect(invoke).toHaveBeenCalledWith("layer_import", {
      projectId: "p",
      path: "/music/break_90bpm.wav",
    });
    await autosaved(() =>
      expect(saved("aux-1a2b3c")).toMatchObject({
        kind: "aux",
        name: "break_90bpm",
        file: "layers/aux-1a2b3c.wav",
        trimDb: -28,
        offsetSec: 5,
      }),
    );
  });

  it("snapped to the beat when Snap is on", async () => {
    await mounted();
    fireEvent.click(screen.getByRole("button", { name: "Snap" }));
    // 7.4 s; at 120 BPM a beat is 0.5 s.
    await drop("/music/break.wav", 100 + 0.74 * 400);
    await autosaved(() => expect(saved("aux-1a2b3c").offsetSec).toBe(7.5));
  });

  it("ignores a drop outside the timeline", async () => {
    await mounted();
    await vi.waitFor(() => expect(dragDrop.handler).not.toBeNull());
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
      left: 100,
      right: 500,
      width: 400,
      top: 0,
      bottom: 10,
    } as DOMRect);
    await act(async () => {
      dragDrop.handler?.({
        payload: {
          type: "drop",
          paths: ["/a.wav"],
          position: { x: 300, y: 400 },
        },
      });
    });
    expect(invoke).not.toHaveBeenCalledWith("layer_import", expect.anything());
  });

  it("with the button, at the start", async () => {
    dialog.mockResolvedValue("/music/break_90bpm.wav");
    await mounted();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Add a sound/ }));
    });
    await settle();
    await autosaved(() => expect(saved("aux-1a2b3c").offsetSec).toBe(0));
  });

  it("can be undone as one step", async () => {
    await mounted();
    await drop("/music/break.wav", 300);
    await screen.findByRole("group", { name: "break_90bpm" });
    fireEvent.keyDown(window, { key: "z", code: "KeyZ", metaKey: true });
    await vi.waitFor(() =>
      expect(screen.queryByRole("group", { name: "break_90bpm" })).toBeNull(),
    );
  });

  it("says why a file was refused", async () => {
    await mounted();
    invoke.mockRejectedValueOnce("This file has no audio stream.");
    await drop("/music/notes.txt", 300);
    expect(await screen.findByText(/no audio stream/)).toBeVisible();
  });
});

describe("a layer's settings", () => {
  it("has an offset in seconds, saved with the document", async () => {
    disk.tracks.push(layer("rain"));
    await mounted();
    await adjust("rain");
    const field = await screen.findByRole("textbox", {
      name: "rain offset (s)",
    });
    fireEvent.change(field, { target: { value: "2.5" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await autosaved(() => expect(saved("rain").offsetSec).toBe(2.5));
  });

  it("is moved by its grip on the timeline, a millisecond with the arrow keys", async () => {
    disk.tracks.push(layer("rain", { offsetSec: 1 }));
    await mounted();
    const grip = await screen.findByRole("slider", { name: "rain offset" });
    fireEvent.keyDown(grip, { key: "ArrowRight" });
    await autosaved(() => expect(saved("rain").offsetSec).toBe(1.001));
  });

  it("loops with a region, and a loop region too short is explained", async () => {
    disk.tracks.push(layer("kit"));
    await mounted();
    await adjust("kit");
    fireEvent.click(await screen.findByRole("checkbox", { name: "Loop" }));
    await autosaved(() => expect(saved("kit").loop.enabled).toBe(true));
    const end = screen.getByRole("textbox", { name: "kit loop end (s)" });
    fireEvent.change(end, { target: { value: "2" } });
    fireEvent.keyDown(end, { key: "Enter" });
    await autosaved(() =>
      expect(saved("kit").loop).toMatchObject({ startSec: 0, endSec: 2 }),
    );
    invoke.mockRejectedValueOnce(
      "The loop region is too short to loop or outside the file.",
    );
    fireEvent.change(end, { target: { value: "0.001" } });
    fireEvent.keyDown(end, { key: "Enter" });
    expect(await screen.findByRole("alert")).toHaveTextContent(/too short/);
  });
});

describe("playback of layers", () => {
  const sources = (): FakeContext["sources"] =>
    (contexts[0] as FakeContext).sources;

  async function play(): Promise<void> {
    await act(async () => {
      fireEvent.keyDown(document.body, { key: " ", code: "Space" });
    });
    await settle();
  }

  it("starts a layer at its offset, with the stems", async () => {
    disk.tracks.push(layer("rain", { offsetSec: 3 }));
    await mounted();
    await screen.findByRole("group", { name: "rain" });
    await settle();
    await play();
    expect(sources()).toHaveLength(3);
    // Stems start at 2.05 on the fake clock; the layer 3 s later, from its first sample.
    expect(sources()[2]?.start).toHaveBeenCalledWith(5.05, 0);
    expect(sources()[2]?.loop).toBe(false);
  });

  it("plays a looping layer's seam-treated file, never the raw loop", async () => {
    disk.tracks.push(layer("kit", { loop: { enabled: true } }));
    await mounted();
    await vi.waitFor(() =>
      expect(fetched).toContain("asset:///p/cache/loops/kit-0123.loop.wav"),
    );
    await settle();
    expect(fetched).not.toContain("asset:///p/layers/kit.wav");
    expect(invoke).toHaveBeenCalledWith("layer_build_loop", {
      doc: expect.objectContaining({ id: "p" }),
      trackId: "kit",
    });
    await play();
    expect(sources()[2]?.loop).toBe(true);
  });
});

describe("the duck's control file (§4.8.13 step 6)", () => {
  const sources = (): FakeContext["sources"] =>
    (contexts[0] as FakeContext).sources;
  const bus = (duck: Partial<HybridBus["duck"]> = {}): HybridBus => ({
    enabled: true,
    members: ["drums", "kit"],
    keyTrackId: "kit",
    duckTargetIds: ["drums"],
    inserts: {},
    duck: {
      enabled: true,
      depthDb: 1.5,
      crossoverHz: 150,
      releaseMs: 120,
      lookaheadMs: 5,
      ...duck,
    },
    room: { enabled: false, irId: "small-room-a", sends: {}, returnDb: 0 },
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
  });
  const keyLoop = () => layer("kit", { loop: { enabled: true }, offsetSec: 1 });
  const play = async (): Promise<void> => {
    await act(async () => {
      fireEvent.keyDown(document.body, { key: " ", code: "Space" });
    });
    await settle();
  };

  it("plays beside the key track's loop, from the same place, into the duck target", async () => {
    disk.tracks.push(keyLoop());
    disk.hybridBus = bus();
    await mounted();
    await vi.waitFor(() =>
      expect(fetched).toContain("asset:///p/cache/control/kit-4567.duck.wav"),
    );
    await settle();
    expect(invoke).toHaveBeenCalledWith("hybrid_build_control", {
      doc: expect.objectContaining({ id: "p" }),
      trackId: "kit",
    });
    await play();
    // drums, bass, the key loop, and its control file.
    expect(sources()).toHaveLength(4);
    const [, , key, control] = sources();
    expect(control?.loop).toBe(true);
    expect(control?.start.mock.lastCall).toEqual(key?.start.mock.lastCall);
    expect(control?.stop.mock.lastCall).toEqual(key?.stop.mock.lastCall);
    // Into a parameter of the duck, not into a track's strip.
    const { gains } = contexts[0] as FakeContext;
    const intoParam = gains.filter((g) =>
      g.connect.mock.calls.some(([to]) => gains.some((o) => o.gain === to)),
    );
    expect(intoParam).toHaveLength(1);
  });

  it("is not built for a bus with no duck target", async () => {
    disk.tracks.push(keyLoop());
    disk.hybridBus = { ...bus(), duckTargetIds: [] };
    await mounted();
    await settle();
    expect(invoke).not.toHaveBeenCalledWith(
      "hybrid_build_control",
      expect.anything(),
    );
    await play();
    expect(sources()).toHaveLength(3);
  });

  it("tells the user when it cannot be built, and the mix plays on", async () => {
    disk.tracks.push(keyLoop());
    disk.hybridBus = bus();
    const open = invoke.getMockImplementation();
    invoke.mockImplementation((command: string, args: never) =>
      command === "hybrid_build_control"
        ? Promise.reject("The loop region is too short.")
        : open?.(command, args),
    );
    await mounted();
    expect(await screen.findByRole("alert")).toHaveTextContent(/too short/);
    await play();
    expect(sources()).toHaveLength(3);
  });
});

describe("the tempo warning (§4.4.6)", () => {
  it("shows the ratio, without blocking, when a layer is more than 1 % off", async () => {
    disk.tracks.push(layer("break_90bpm"));
    await mounted();
    const note = await screen.findByRole("status");
    expect(note).toHaveTextContent("90 BPM");
    expect(note).toHaveTextContent("120 BPM");
    expect(note).toHaveTextContent("0.75");
    expect(screen.getByRole("group", { name: "break_90bpm" })).toBeVisible();
  });

  it("is not shown for a layer at the project's tempo", async () => {
    disk.tracks.push(layer("break_120bpm"));
    await mounted();
    await screen.findByRole("group", { name: "break_120bpm" });
    expect(screen.queryByRole("status")).toBeNull();
  });
});

it("brings the layers back when the project is reopened", async () => {
  disk.tracks.push(layer("rain", { offsetSec: 2, trimDb: -30 }));
  await mounted();
  cleanup();
  await mounted();
  const strip = within(await screen.findByRole("group", { name: "rain" }));
  fireEvent.click(strip.getByRole("button", { name: "More for rain" }));
  expect(strip.getByRole("slider", { name: "rain trim" })).toHaveAttribute(
    "aria-valuenow",
    "-30",
  );
});
