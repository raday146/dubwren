/**
 * The Mix screen's arrangement aids (SPEC §4.4.7): interval grid, sections, loudness lane;
 * and the two spots where mute and solo live (§4.4.3), over fake Web Audio and a fake core.
 */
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
  Section,
  Track,
} from "../../../contracts/src/project";
import { contexts, FakeContext } from "../prep/fakeAudio";
import { row, wav } from "../prep/playbackHelpers";
import Mix from "./Mix";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  convertFileSrc: (path: string) => `asset://${path}`,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: () => Promise.resolve(() => undefined),
}));

function track(id: string): Track {
  return {
    id,
    kind: "stem",
    name: id,
    file: `stems/${id}.wav`,
    preppedFile: `prep/${id}.wav`,
    variant: "prepped",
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
  };
}

const section = (id: string, startSec: number, name = id): Section => ({
  id,
  name,
  startSec,
  color: "section.1",
});

const BUS = {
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
} satisfies HybridBus;

/** The core: it holds the document and accepts every save. */
let disk: ProjectDocument;
let revision = 0;
/** What `fetch` answers, by URL; anything else is four frames of audio. */
let files: Record<string, ArrayBuffer>;

/** A loudness curve over the 10 s stems: 7 s at −14 LUFS, then −20 (values 0 … 70 start 3 s windows). */
function curve(): ArrayBuffer {
  const view = new DataView(new ArrayBuffer(71 * 4));
  for (let i = 0; i < 71; i++) view.setFloat32(i * 4, i < 40 ? -14 : -20, true);
  return view.buffer;
}

beforeEach(() => {
  contexts.length = 0;
  revision = 0;
  files = { "asset:///cache/loudness/source.loudness.f32": curve() };
  disk = {
    schemaVersion: 7,
    id: "p",
    bpm: { value: 120, source: "user", firstBeatSec: 0 },
    source: { durationSec: 10 },
    sections: [],
    view: {
      grid: { mode: "bars", bars: 8, seconds: 10 },
      showLoudnessLane: false,
    },
    tracks: [track("drums"), track("bass")],
    updatedAt: "r0",
  } as unknown as ProjectDocument;
  vi.stubGlobal("AudioContext", FakeContext);
  vi.stubGlobal("fetch", (url: string) =>
    Promise.resolve({
      ok: true,
      status: 206,
      arrayBuffer: () => Promise.resolve(files[url] ?? wav()),
    }),
  );
  invoke.mockReset();
  invoke.mockImplementation((command: string, args: unknown) => {
    if (command === "project_open") return Promise.resolve(disk);
    if (command === "project_save") {
      disk = (args as { doc: ProjectDocument }).doc;
      return Promise.resolve({ saved: true, updatedAt: `r${++revision}` });
    }
    if (command === "prep_tracks") {
      return Promise.resolve(["drums", "bass"].map((id) => row(id)));
    }
    if (command === "loudness_curve") {
      return Promise.resolve({
        file: "/cache/loudness/source.loudness.f32",
        hopMs: 100,
        windowMs: 3000,
      });
    }
    return Promise.reject(new Error(command));
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const settle = (): Promise<void> =>
  act(() => new Promise<void>((done) => setTimeout(done, 20)));

async function mounted(): Promise<void> {
  render(<Mix projectId="p" coreWrites={0} />);
  await screen.findByRole("group", { name: "Drums" });
  await settle();
}

const autosaved = (check: () => void): Promise<unknown> =>
  vi.waitFor(check, { timeout: 2000 });
const lines = (): string[] =>
  [...document.querySelectorAll<HTMLElement>("[data-grid-line]")].map(
    (el) => el.style.left,
  );
const pickGrid = (value: string): void => {
  fireEvent.change(screen.getByRole("combobox", { name: "Grid" }), {
    target: { value },
  });
};
const undo = (): void => {
  fireEvent.keyDown(window, { key: "z", code: "KeyZ", metaKey: true });
};
/** Puts the playhead at `fraction` of the 10 s song, by clicking the first waveform. */
function seekTo(fraction: number): void {
  const wave = screen.getByRole("img", { name: "Drums waveform" })
    .parentElement as HTMLElement;
  vi.spyOn(wave, "getBoundingClientRect").mockReturnValue({
    left: 0,
    width: 1000,
  } as DOMRect);
  fireEvent.click(wave, { clientX: fraction * 1000 });
}
const addSection = async (): Promise<void> => {
  await act(async () => {
    fireEvent.keyDown(document.body, {
      key: "M",
      code: "KeyM",
      shiftKey: true,
    });
  });
};

describe("the interval grid", () => {
  it("defaults to every 8 bars, which at 120 BPM is a line at 0:00 of a 10 s song", async () => {
    await mounted();
    expect(screen.getByRole("combobox", { name: "Grid" })).toHaveValue(
      "bars:8",
    );
    expect(lines()).toEqual(["0%"]);
  });

  it("puts bar lines on the boundaries of BPM and first-beat marker, and saves the choice", async () => {
    disk.bpm.firstBeatSec = 0.5;
    await mounted();
    pickGrid("bars:1");
    // 2 s bars from 0.5 s: 0.5, 2.5, 4.5, 6.5, 8.5 s of 10 s.
    expect(lines()).toEqual(["5%", "25%", "45%", "65%", "85%"]);
    expect(screen.getByText("3")).toBeInTheDocument();
    await autosaved(() =>
      expect(disk.view.grid).toEqual({ mode: "bars", bars: 1, seconds: 10 }),
    );
    pickGrid("bars:4");
    await autosaved(() => expect(disk.view.grid.bars).toBe(4));
  });

  it("follows the first-beat marker as it is nudged", async () => {
    await mounted();
    pickGrid("bars:2");
    expect(lines()).toEqual(["0%", "40%", "80%"]);
    fireEvent.keyDown(screen.getByRole("slider", { name: "First beat" }), {
      key: "ArrowRight",
    });
    expect(lines()[0]).toBe("0.01%");
  });

  it("puts time lines on multiples of the interval, mm:ss, with no tempo needed", async () => {
    disk.bpm.value = null;
    await mounted();
    pickGrid("time:5");
    expect(lines()).toEqual(["0%", "50%", "100%"]);
    expect(screen.getByText("0:05")).toBeInTheDocument();
    await autosaved(() => expect(disk.view.grid.mode).toBe("time"));
    expect(disk.view.grid.seconds).toBe(5);
  });

  it("can be off, and undone", async () => {
    await mounted();
    pickGrid("off");
    expect(lines()).toEqual([]);
    await autosaved(() => expect(disk.view.grid.mode).toBe("off"));
    undo();
    expect(lines()).toEqual(["0%"]);
  });
});

describe("sections", () => {
  it("are added at the playhead with ⇧M, and undone", async () => {
    await mounted();
    seekTo(0.29);
    await addSection();
    await autosaved(() => expect(disk.sections).toHaveLength(1));
    expect(disk.sections[0]).toMatchObject({ name: "Intro", startSec: 2.9 });
    expect(
      screen.getByRole("button", { name: "Loop Intro" }),
    ).toBeInTheDocument();
    undo();
    await autosaved(() => expect(disk.sections).toEqual([]));
  });

  it("are not added by ⇧M while typing", async () => {
    await mounted();
    const field = document.createElement("input");
    document.body.append(field);
    await act(async () => {
      fireEvent.keyDown(field, { key: "M", code: "KeyM", shiftKey: true });
    });
    field.remove();
    expect(screen.queryByRole("button", { name: /^Loop/ })).toBeNull();
  });

  it("are renamed by double-click", async () => {
    disk.sections = [section("a", 0, "Intro")];
    await mounted();
    fireEvent.doubleClick(screen.getByRole("button", { name: "Loop Intro" }));
    const field = screen.getByRole("textbox", { name: "Section name" });
    fireEvent.change(field, { target: { value: "Drop" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await autosaved(() => expect(disk.sections[0]?.name).toBe("Drop"));
    undo();
    await autosaved(() => expect(disk.sections[0]?.name).toBe("Intro"));
  });

  it("keep their name when the rename is cancelled with Escape", async () => {
    disk.sections = [section("a", 0, "Intro")];
    await mounted();
    fireEvent.doubleClick(screen.getByRole("button", { name: "Loop Intro" }));
    const field = screen.getByRole("textbox", { name: "Section name" });
    fireEvent.change(field, { target: { value: "Drop" } });
    fireEvent.keyDown(field, { key: "Escape" });
    expect(screen.getByRole("button", { name: "Loop Intro" })).toBeVisible();
  });

  it.each(["Delete", "Backspace"])(
    "are removed by %s on the focused handle, and brought back by ⌘Z",
    async (key) => {
      disk.sections = [section("a", 0, "Intro"), section("b", 5, "Verse")];
      await mounted();
      fireEvent.keyDown(screen.getByRole("slider", { name: "Verse start" }), {
        key,
      });
      await autosaved(() =>
        expect(disk.sections.map((x) => x.id)).toEqual(["a"]),
      );
      expect(screen.queryByRole("button", { name: "Loop Verse" })).toBeNull();
      undo();
      await autosaved(() =>
        expect(disk.sections.map((x) => x.id)).toEqual(["a", "b"]),
      );
      expect(
        screen.getByRole("button", { name: "Loop Verse" }),
      ).toBeInTheDocument();
    },
  );

  describe("dragged", () => {
    async function drag(clientX: number): Promise<void> {
      disk.sections = [section("a", 0, "Intro"), section("b", 5, "Verse")];
      await mounted();
      const handle = screen.getByRole("slider", { name: "Verse start" });
      vi.spyOn(
        handle.parentElement?.parentElement as HTMLElement,
        "getBoundingClientRect",
      ).mockReturnValue({ left: 100, width: 1000 } as DOMRect);
      fireEvent.pointerDown(handle, { clientX: 600, pointerId: 1, button: 0 });
      fireEvent.pointerMove(handle, { clientX: 400, pointerId: 1 });
      fireEvent.pointerMove(handle, { clientX, pointerId: 1 });
      fireEvent.pointerUp(handle, { pointerId: 1 });
    }

    it("go where they are dropped, as one undo step", async () => {
      await drag(431);
      // 331 px of 1000 is 3.31 s.
      await autosaved(() => expect(disk.sections[1]?.startSec).toBe(3.31));
      undo();
      await autosaved(() => expect(disk.sections[1]?.startSec).toBe(5));
    });
  });

  it("snap to the nearest bar while Snap is on", async () => {
    disk.sections = [section("a", 5, "Verse")];
    await mounted();
    fireEvent.click(screen.getByRole("button", { name: "Snap" }));
    const handle = screen.getByRole("slider", { name: "Verse start" });
    vi.spyOn(
      handle.parentElement?.parentElement as HTMLElement,
      "getBoundingClientRect",
    ).mockReturnValue({ left: 0, width: 1000 } as DOMRect);
    fireEvent.pointerDown(handle, { clientX: 500, pointerId: 1, button: 0 });
    // 3.1 s; the 2 s bars at 120 BPM make 4 s the nearest line.
    fireEvent.pointerMove(handle, { clientX: 310, pointerId: 1 });
    fireEvent.pointerUp(handle, { pointerId: 1 });
    await autosaved(() => expect(disk.sections[0]?.startSec).toBe(4));
  });

  it("are nudged by the arrow keys exactly, even while Snap is on", async () => {
    disk.sections = [section("a", 5.5, "Verse")];
    await mounted();
    fireEvent.click(screen.getByRole("button", { name: "Snap" }));
    const handle = screen.getByRole("slider", { name: "Verse start" });
    // 0.1 s, not the nearest bar line (the 2 s bars at 120 BPM make 6 s the nearest to 5.6 s).
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    await autosaved(() => expect(disk.sections[0]?.startSec).toBe(5.6));
    // Shift is 1 s: 6.6 s, not the line at 6 s.
    fireEvent.keyDown(handle, { key: "ArrowRight", shiftKey: true });
    await autosaved(() => expect(disk.sections[0]?.startSec).toBe(6.6));
  });

  it("round-trip: what is saved is what reopens", async () => {
    disk.sections = [section("a", 0, "Intro"), section("b", 4, "My drop")];
    await mounted();
    expect(screen.getByRole("button", { name: "Loop My drop" })).toBeVisible();
    expect(
      screen.getByRole("slider", { name: "My drop start" }),
    ).toHaveAttribute("aria-valuenow", "4");
  });

  describe("selected for loop playback", () => {
    it("loops the range from its start, and clicking again plays on", async () => {
      disk.sections = [section("a", 0, "Intro"), section("b", 4, "Verse")];
      await mounted();
      fireEvent.click(screen.getByRole("button", { name: "Loop Intro" }));
      await settle();
      fireEvent.keyDown(document.body, { key: " ", code: "Space" });
      await settle();
      const ctx = contexts[0] as FakeContext;
      expect(ctx.sources[0]).toMatchObject({
        loop: true,
        loopStart: 0,
        loopEnd: 4,
      });
      expect(
        screen.getByRole("button", { name: "Loop Intro" }),
      ).toHaveAttribute("aria-pressed", "true");

      fireEvent.click(screen.getByRole("button", { name: "Loop Intro" }));
      expect(ctx.sources[0]?.loop).toBe(false);
      expect(
        screen.getByRole("button", { name: "Loop Intro" }),
      ).toHaveAttribute("aria-pressed", "false");
    });

    it("loops the last section to the end of the song", async () => {
      disk.sections = [section("a", 0, "Intro"), section("b", 4, "Verse")];
      await mounted();
      fireEvent.click(screen.getByRole("button", { name: "Loop Verse" }));
      fireEvent.keyDown(document.body, { key: " ", code: "Space" });
      await settle();
      const ctx = contexts[0] as FakeContext;
      expect(ctx.sources[0]).toMatchObject({ loopStart: 4, loopEnd: 10 });
      expect(ctx.sources[0]?.start).toHaveBeenCalledWith(2.05, 4);
    });

    it("ends when the playhead is put outside the range", async () => {
      disk.sections = [section("a", 0, "Intro"), section("b", 4, "Verse")];
      await mounted();
      fireEvent.click(screen.getByRole("button", { name: "Loop Intro" }));
      seekTo(0.7);
      expect(
        screen.getByRole("button", { name: "Loop Intro" }),
      ).toHaveAttribute("aria-pressed", "false");
    });
  });
});

describe("the loudness lane", () => {
  it("is off until asked for, and is then drawn from the conformed source", async () => {
    await mounted();
    expect(screen.queryByRole("img", { name: /Loudness/ })).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith(
      "loudness_curve",
      expect.anything(),
    );

    fireEvent.click(screen.getByRole("checkbox", { name: "Loudness lane" }));
    expect(
      await screen.findByRole("img", { name: /Loudness .*conformed source/ }),
    ).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith("loudness_curve", { projectId: "p" });
    await autosaved(() => expect(disk.view.showLoudnessLane).toBe(true));
  });

  it("shows each section's average in the section strip", async () => {
    disk.view.showLoudnessLane = true;
    disk.sections = [section("a", 0, "Intro"), section("b", 5, "Verse")];
    await mounted();
    // Windows centred in 0–5 s start at 0 … 3.4 s: all −14. In 5–10 s: from 3.5 s on, −14 up to
    // 3.9 s then −20 (start index 40 is 4.0 s).
    const intro = screen.getByRole("button", { name: "Loop Intro" });
    expect(within(intro).getByText("−14.0 LUFS")).toBeVisible();
    const verse = screen.getByRole("button", { name: "Loop Verse" });
    expect(within(verse).getByText(/LUFS/)).toBeVisible();
    expect(within(verse).queryByText("−14.0 LUFS")).toBeNull();
  });

  it("does not move by a Hybrid Bus's D: it is drawn from the conformed source (§4.4.3)", async () => {
    disk.view.showLoudnessLane = true;
    // The window starting at 4.0 s is centred on 5.5 s, the Verse's start: on the boundary, so a
    // shift of the lane by even D (about 1 ms) would move it from one section to the other.
    disk.sections = [section("a", 0, "Intro"), section("b", 5.5, "Verse")];
    disk.hybridBus = { ...BUS, members: ["drums"] };
    await mounted();
    const intro = screen.getByRole("button", { name: "Loop Intro" });
    expect(within(intro).getByText("−14.0 LUFS")).toBeVisible();
    const verse = screen.getByRole("button", { name: "Loop Verse" });
    expect(within(verse).getByText("−20.0 LUFS")).toBeVisible();
  });

  it("says why when the engine cannot give a curve", async () => {
    invoke.mockImplementation((command: string) => {
      if (command === "loudness_curve") return Promise.reject("No source");
      if (command === "prep_tracks") {
        return Promise.resolve(["drums", "bass"].map((id) => row(id)));
      }
      return Promise.resolve(disk);
    });
    disk.view.showLoudnessLane = true;
    await mounted();
    expect(await screen.findByText(/No source/)).toBeVisible();
  });
});

describe("mute and solo", () => {
  it("are in the row's header alone, and the strip's M is the same state", async () => {
    await mounted();
    const header = within(
      screen.getByRole("listitem", { name: "Drums timeline row" }),
    );
    const strip = screen.getByRole("group", { name: "Drums" });
    expect(
      within(strip).queryByRole("button", { name: /Mute|Solo/ }),
    ).toBeNull();
    fireEvent.click(header.getByRole("button", { name: "Solo Drums" }));
    expect(header.getByRole("button", { name: "Solo Drums" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.keyDown(strip, { key: "m", code: "KeyM" });
    expect(header.getByRole("button", { name: "Mute Drums" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(header.getByRole("button", { name: "Solo Drums" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });
});

it("nudges the first-beat marker by a millisecond even while Snap is on", async () => {
  await mounted();
  fireEvent.click(screen.getByRole("button", { name: "Snap" }));
  fireEvent.keyDown(screen.getByRole("slider", { name: "First beat" }), {
    key: "ArrowRight",
  });
  await autosaved(() => expect(disk.bpm.firstBeatSec).toBe(0.001));
});

it("tells what the first-beat marker is for", async () => {
  await mounted();
  expect(screen.getByRole("slider", { name: "First beat" })).toHaveAttribute(
    "title",
    "First beat: drag, or nudge ±1 ms",
  );
});
