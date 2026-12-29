/** The Split screen in the "Guided" layout (SPEC §5.3), inside its song. */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProjectDocument, Track } from "../../contracts/src/project";
import lofi from "../../engine/src/dubwren_engine/presets/lofi-tape-prep.json";
import raw from "../../engine/src/dubwren_engine/presets/raw.json";
import swap from "../../engine/src/dubwren_engine/presets/drum-replace-prep.json";
import { row, stubAudio } from "./prep/playbackHelpers";
import type { AppliedPrep, PrepPreset, PrepTrack } from "./prep/types";
import Project from "./Project";

const invoke = vi.hoisted(() => vi.fn());
const drag = vi.hoisted(() => ({
  handlers: new Set<(event: { payload: object }) => void>(),
}));
const jobs = vi.hoisted(
  () => new Map<string, Set<(e: { payload: unknown }) => void>>(),
);
const pick = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  convertFileSrc: (path: string) => `asset://${path}`,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string, handler: (e: { payload: unknown }) => void) => {
    const all = jobs.get(name) ?? new Set();
    jobs.set(name, all.add(handler));
    return Promise.resolve(() => all.delete(handler));
  },
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: (handler: (event: { payload: object }) => void) => {
      drag.handlers.add(handler);
      return Promise.resolve(() => drag.handlers.delete(handler));
    },
  }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: pick }));

const BUILT_IN = [raw, swap, lofi] as unknown as PrepPreset[];
const MINE = {
  ...swap,
  id: "custom-mine",
  name: "Mine",
  builtIn: false,
  basedOn: { id: "drum-replace-prep", version: "1.0.0" },
} as unknown as PrepPreset;

const GUIDE: PrepTrack = {
  ...row("drums.guide", true),
  name: "drums",
  role: "guide",
  label: "guide",
};
const SWAPPED = [row("no_drums"), GUIDE];

function track(id: string, over: Partial<Track> = {}): Track {
  return {
    id,
    kind: "stem",
    name: id,
    file: `stems/${id}.wav`,
    preppedFile: `stems/prep/${id}.wav`,
    variant: "prepped",
    color: "stem.other",
    trimDb: 0,
    faderDb: 0,
    pan: 0,
    hpf: { enabled: false, freqHz: 20 },
    lpf: { enabled: false, freqHz: 20_000 },
    mute: id.endsWith(".guide"),
    solo: false,
    offsetSec: 0,
    loop: { enabled: false },
    ...over,
  };
}

const LOOP = track("loop", {
  kind: "aux",
  name: "break_84bpm",
  offsetSec: 0.2,
  loop: { enabled: true },
  drumLoop: {
    guideTrackId: "drums.guide",
    align: {
      lagSec: 0.2,
      confidence: 0.9,
      method: "auto",
      alternatives: [0.2],
    },
    nudgeMs: 0,
    loopBpm: 84.2,
    seam: { mode: "fade", samples: 220 },
  },
});

let presets: PrepPreset[];
let rows: PrepTrack[] | null;
let applied: AppliedPrep | null;
let doc: ProjectDocument;
/** Whether a choice (by preset id and quality) can use stems that are there. */
let reuses: (presetId: string, quality: string) => boolean;
let cached: boolean;

function answer(command: string, args: Record<string, unknown> = {}): unknown {
  switch (command) {
    case "prep_list_presets":
      return presets;
    case "prep_custom_failures":
      return [];
    case "prep_applied":
      return applied;
    case "prep_tracks":
      return rows;
    case "project_open":
      return doc;
    // As the core: it refuses a document that is not made from the latest one.
    case "project_save": {
      const sent = args.doc as ProjectDocument;
      if (sent.updatedAt !== doc.updatedAt) return { saved: false, doc };
      doc = { ...sent, updatedAt: `${sent.updatedAt}+` };
      return { saved: true, updatedAt: doc.updatedAt };
    }
    case "prep_set_variant":
      doc = {
        ...doc,
        updatedAt: `${doc.updatedAt}+`,
        tracks: doc.tracks.map((t) =>
          t.id === args.trackId
            ? { ...t, variant: args.variant as Track["variant"] }
            : t,
        ),
      };
      return null;
    case "source_waveform":
      return row("source").raw;
    case "estimate_project_bpm":
      return { bpm: 84.1, confidence: 1, alternatives: [] };
    case "layer_build_loop":
      return { loopFile: "/p/loop.wav", periodSamples: 88_200 };
    case "layer_file":
      return row("loop").raw;
    case "prep_run":
    case "drum_loop_load":
    case "drum_loop_align":
      return { jobId: "job-1" };
    case "prep_plan": {
      const { presetId, quality } = args as Record<string, string>;
      const reuse = reuses(presetId ?? "", quality ?? "");
      const preset = presets.find((p) => p.id === presetId);
      return {
        separation: {
          action: reuse ? "reuse" : "run",
          model: preset?.separation.model,
          stemsKey: reuse ? "k" : null,
          ...(rows && { current: { overlap: 0.25, shifts: 0 } }),
        },
        derive: [],
        outputs: (preset?.outputs ?? []).map(({ stem, role }) => ({
          stem,
          role,
          cached: cached && reuse,
        })),
        presetHash: "ab",
        estimatedSec: 1,
      };
    }
    default:
      return null;
  }
}

beforeEach(() => {
  stubAudio();
  jobs.clear();
  drag.handlers.clear();
  pick.mockReset();
  localStorage.clear();
  presets = BUILT_IN;
  rows = SWAPPED;
  applied = {
    presetId: "drum-replace-prep",
    presetVersion: "1.0.0",
    quality: "standard",
    params: { method: "minus", kickRoom: -2, monoBelow: 120, warmth: 20 },
  };
  doc = {
    schemaVersion: 7,
    bpm: { value: 84.1, source: "estimated", firstBeatSec: 0 },
    prep: { presetId: "drum-replace-prep" },
    tracks: [track("no_drums"), track("drums.guide")],
    hybridBus: null,
    updatedAt: "r0",
  } as unknown as ProjectDocument;
  reuses = (_, quality) => quality !== "high";
  cached = true;
  invoke.mockReset();
  invoke.mockImplementation((command: string, args?: Record<string, unknown>) =>
    Promise.resolve(answer(command, args)),
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    fillRect: vi.fn(),
    fillStyle: "",
  } as unknown as CanvasRenderingContext2D);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const SOURCE = {
  projectDir: "/p/song",
  name: "9 AM",
  sr: 44_100,
  channels: 2,
  durationSec: 128,
  lufsI: -11.8,
  truePeakDbtp: -1.2,
  importedAt: Date.UTC(2026, 11, 12, 12),
  warnings: ["It was downmixed to stereo."],
};

/** Long enough for a plan and then the cards' notes; React renders only after each `act`. */
async function settle(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await act(() => new Promise<void>((done) => setTimeout(done, 130)));
  }
}

async function open(): Promise<void> {
  render(
    <Project
      source={SOURCE}
      active
      onBack={() => undefined}
      onBusy={() => undefined}
    />,
  );
  await settle();
}

const unsplit = (): void => {
  rows = null;
  applied = null;
  doc = { ...doc, prep: null, tracks: [] };
  reuses = () => false;
};

const QUESTION = "What do you want to do with this track?";
const cards = (): HTMLElement =>
  screen.getByRole("radiogroup", { name: QUESTION });
const card = (name: string): HTMLElement => screen.getByRole("radio", { name });
const button = (name: string | RegExp): HTMLElement =>
  screen.getByRole("button", { name });
async function press(name: string | RegExp): Promise<void> {
  await act(async () => {
    fireEvent.click(button(name));
  });
}
async function choose(name: string): Promise<void> {
  fireEvent.click(card(name));
  await settle();
}
const calls = (command: string): unknown[] =>
  invoke.mock.calls
    .filter(([c]) => c === command)
    .map(([, args]) => args as unknown);
async function emit(name: string, payload: unknown): Promise<void> {
  await act(async () => {
    jobs.get(name)?.forEach((handler) => {
      handler({ payload });
    });
  });
}

describe("the choices", () => {
  it("are three cards in the SPEC's words, then the custom ones, labelled", async () => {
    presets = [...BUILT_IN.slice(0, 1), MINE, ...BUILT_IN.slice(1)];
    await open();
    expect(
      within(cards())
        .getAllByRole("radio")
        .map((r) => r.getAttribute("aria-label")),
    ).toEqual([
      "Just split it",
      "Replace the drums",
      "Lo-fi tape stems",
      "Mine",
    ]);
    expect(card("Lo-fi tape stems")).toHaveAccessibleDescription(
      "Gentle tape warmth. Drums and vocals stay clean unless you turn them on.",
    );
    expect(card("Mine")).toHaveAccessibleDescription(
      /^Custom .*Based on Replace the drums 1\.0\.0/,
    );
    expect(button("Rename Mine")).toBeVisible();
    expect(button("Delete Mine")).toBeVisible();
  });

  it("show the chosen one on a song that is split already, with no Change button", async () => {
    await open();
    expect(card("Replace the drums")).toBeChecked();
    expect(screen.queryByRole("button", { name: "Change" })).toBeNull();
    expect(screen.getByText("You can switch any time.")).toBeInTheDocument();
  });

  it("say which one made the stems while another is chosen", async () => {
    await open();
    expect(card("Replace the drums")).not.toHaveAccessibleDescription(/In use/);
    await choose("Just split it");
    expect(card("Replace the drums")).toHaveAccessibleDescription(/In use/);
  });

  it("say when they need a new separation, before the main button is clicked", async () => {
    await open();
    const needs = (): string[] =>
      within(cards())
        .getAllByRole("radio")
        .filter((r) =>
          (r.getAttribute("aria-describedby") ?? "")
            .split(" ")
            .some((id) =>
              document
                .getElementById(id)
                ?.textContent?.includes("Needs a new separation"),
            ),
        )
        .map((r) => r.getAttribute("aria-label") ?? "");
    expect(needs()).toEqual([]);
    fireEvent.click(screen.getByRole("radio", { name: "High quality" }));
    await settle();
    expect(needs()).toEqual([
      "Just split it",
      "Replace the drums",
      "Lo-fi tape stems",
    ]);
  });

  it("say nothing of it on a song with no stems yet: it is all new", async () => {
    unsplit();
    await open();
    expect(screen.queryByText("Needs a new separation.")).toBeNull();
  });
});

describe("a song split into six by an older version", () => {
  beforeEach(() => {
    applied = {
      presetId: "raw-6",
      presetVersion: "1.0.0",
      quality: "standard",
      params: {},
    };
    rows = [row("guitar"), row("piano")];
  });

  it("says what made its stems, offers no six-stem split, and goes on to Mix", async () => {
    await open();
    expect(screen.queryByRole("radio", { name: "Split into six" })).toBeNull();
    expect(
      screen.getByText(/The stems were made with Split into six · Standard/),
    ).toBeInTheDocument();
    expect(button("Continue to Mix")).toBeEnabled();
    await choose("Lo-fi tape stems");
    expect(
      screen.queryByRole("button", { name: "Continue to Mix" }),
    ).toBeNull();
  });
});

describe("More options", () => {
  it("is closed at first and holds the knobs, quality, steps, Save as Custom and Advanced", async () => {
    await open();
    const more = screen.getByText("More options").closest("details");
    expect(more).not.toHaveAttribute("open");
    for (const inside of [
      screen.getByRole("slider", { name: "Tape warmth" }),
      screen.getByRole("radiogroup", { name: "Quality" }),
      screen.getByText("All step settings"),
      button("Save as Custom…"),
      screen.getByRole("slider", { name: "Overlap" }),
    ]) {
      expect(more).toContainElement(inside);
    }
    // What it leaves out stands beside the main button.
    expect(more).not.toContainElement(screen.getByText(/Reusing stems ✓/));
  });
});

describe("the main button", () => {
  const primary = (): (string | null)[] =>
    [...document.querySelectorAll("button.primary")].map((b) => b.textContent);

  it("separates a new song", async () => {
    unsplit();
    await open();
    expect(primary()).toEqual(["Separate"]);
    await press("Separate");
    expect(calls("prep_run")).toHaveLength(1);
  });

  it("goes on to Mix when there is nothing to do", async () => {
    await open();
    expect(primary()).toEqual(["Continue to Mix"]);
    expect(button("Export stems")).toBeInTheDocument();
    await press("Continue to Mix");
    expect(
      screen.getByRole("button", { name: "Mix", current: "step" }),
    ).toBeInTheDocument();
    expect(calls("prep_run")).toHaveLength(0);
  });

  it.each([
    ["is on its way", () => new Promise(() => undefined)],
    ["has failed", () => Promise.reject("No plan.")],
  ])("claims nothing while the plan %s", async (_when, planned) => {
    invoke.mockImplementation((command: string, args?: object) =>
      command === "prep_plan"
        ? planned()
        : Promise.resolve(answer(command, args as Record<string, unknown>)),
    );
    await open();
    expect(card("Replace the drums")).toBeChecked();
    expect(
      screen.queryByRole("button", { name: "Continue to Mix" }),
    ).toBeNull();
    expect(button("Prepare")).toBeDisabled();
  });

  it("prepares another choice, or other settings, from the same stems", async () => {
    await open();
    await choose("Just split it");
    expect(primary()).toEqual(["Prepare"]);
    await choose("Replace the drums");
    expect(primary()).toEqual(["Continue to Mix"]);
    fireEvent.change(screen.getByRole("slider", { name: "Tape warmth" }), {
      target: { value: "40" },
    });
    await settle();
    expect(primary()).toEqual(["Prepare"]);
  });

  it("prepares again when the files are gone, or stems of other speeds are asked for", async () => {
    cached = false;
    await open();
    expect(primary()).toEqual(["Prepare"]);
    cached = true;
    fireEvent.change(screen.getByRole("slider", { name: "Shifts" }), {
      target: { value: "2" },
    });
    await settle();
    expect(primary()).toEqual(["Prepare"]);
  });
});

describe("a switch that would reset part of the mix", () => {
  const mixed = (): void => {
    doc = {
      ...doc,
      tracks: [track("no_drums", { faderDb: -3 }), track("drums.guide")],
    };
  };

  it("asks first, says what would be lost, and does nothing on Cancel", async () => {
    mixed();
    await open();
    await choose("Just split it");
    await press("Prepare");
    const ask = screen.getByRole("alertdialog", {
      name: "Switch to Just split it?",
    });
    expect(within(ask).getAllByRole("listitem")).toHaveLength(1);
    expect(ask).toHaveTextContent("Music: level");
    expect(ask).toHaveTextContent("You can't undo this.");
    expect(calls("prep_run")).toHaveLength(0);
    fireEvent.click(within(ask).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(calls("prep_run")).toHaveLength(0);
    expect(button("Prepare")).toHaveFocus();
  });

  it("runs once the user agrees", async () => {
    mixed();
    await open();
    await choose("Just split it");
    await press("Prepare");
    await press("Switch");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(calls("prep_run")).toEqual([
      expect.objectContaining({ presetId: "raw" }),
    ]);
  });

  /** Flips a row's Raw/Prep on this screen. */
  async function play(name: string, side: "Raw" | "Prep"): Promise<void> {
    const toggle = screen.getByRole("radiogroup", { name: `${name} source` });
    fireEvent.click(within(toggle).getByRole("radio", { name: side }));
    await settle(1);
  }
  const question = (): HTMLElement | null => screen.queryByRole("alertdialog");

  it("knows of a row set to Raw on this screen", async () => {
    await open();
    await play("Music", "Raw");
    await choose("Just split it");
    await press("Prepare");
    expect(question()).toHaveTextContent("Music: Raw or Prep");
    expect(calls("prep_run")).toHaveLength(0);
  });

  it("knows of a row set to Raw on Mix and back to Prep on this screen", async () => {
    doc = {
      ...doc,
      tracks: [track("no_drums", { variant: "raw" }), track("drums.guide")],
    };
    rows = [{ ...row("no_drums"), variant: "raw" }, GUIDE];
    await open();
    await play("Music", "Prep");
    await choose("Just split it");
    await press("Prepare");
    expect(question()).toBeNull();
    expect(calls("prep_run")).toHaveLength(1);
  });

  it("does not ask for what the first loop set up in the Hybrid Bus by itself", async () => {
    doc = {
      ...doc,
      tracks: [...doc.tracks, LOOP],
      hybridBus: {
        members: ["no_drums", "loop"],
        duckTargetIds: ["no_drums"],
        inserts: {},
        room: { sends: { no_drums: -18, loop: -18 } },
        touched: [],
      },
    } as unknown as ProjectDocument;
    await open();
    await choose("Just split it");
    await press("Prepare");
    expect(question()).toBeNull();
    expect(calls("prep_run")).toHaveLength(1);
  });

  it("asks before the same choice is prepared again too, as Raw goes back to Prep", async () => {
    await open();
    await play("Music", "Raw");
    fireEvent.change(screen.getByRole("slider", { name: "Tape warmth" }), {
      target: { value: "40" },
    });
    await settle();
    await press("Prepare");
    expect(
      screen.getByRole("alertdialog", {
        name: "Prepare Replace the drums again?",
      }),
    ).toHaveTextContent("These go back from Raw to Prep: Music.");
    await press("Prepare again");
    expect(calls("prep_run")).toHaveLength(1);
  });

  it.each([
    ["E_SEP_FAILED", "Try again"],
    ["E_SEP_OOM", "Retry with lower memory use"],
  ])(
    "asks again when a run failed (%s) and is retried",
    async (code, retry) => {
      mixed();
      await open();
      await choose("Just split it");
      await press("Prepare");
      await press("Switch");
      await emit("job://error", {
        jobId: "job-1",
        code,
        message: "It broke.",
        retryable: true,
      });
      await press(retry);
      expect(question()).toHaveTextContent("Music: level");
      expect(calls("prep_run")).toHaveLength(1);
      await press("Switch");
      expect(calls("prep_run")).toHaveLength(2);
    },
  );

  it("does not run, and says why, when the mix cannot be read", async () => {
    await open();
    await choose("Just split it");
    invoke.mockImplementation((command: string, args?: object) =>
      command === "project_open"
        ? Promise.reject("The project is damaged.")
        : Promise.resolve(answer(command, args as Record<string, unknown>)),
    );
    await press("Prepare");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The project is damaged.",
    );
    expect(calls("prep_run")).toHaveLength(0);
  });

  it("does not ask when nothing is lost", async () => {
    await open();
    await choose("Just split it");
    await press("Prepare");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(calls("prep_run")).toHaveLength(1);
  });
});

describe("the header and the song info", () => {
  it("has the length and the BPM, which opens the tempo controls", async () => {
    await open();
    const header = within(screen.getByRole("banner"));
    expect(header.getByText("2:08")).toBeVisible();
    const bpm = header.getByText("84.1 BPM");
    const tempo = header.getByRole("group", { name: "Tempo" });
    expect(tempo).not.toBeVisible();
    fireEvent.click(bpm);
    expect(tempo).toBeVisible();
    for (const name of ["½×", "2×", "Tap"]) {
      expect(within(tempo).getByRole("button", { name })).toBeVisible();
    }
    fireEvent.keyDown(tempo, { key: "Escape" });
    expect(tempo).not.toBeVisible();
    fireEvent.click(bpm);
    fireEvent.pointerDown(document.body);
    expect(tempo).not.toBeVisible();
  });

  it("opens the tempo controls on an error, so that it is seen", async () => {
    invoke.mockImplementation((command: string, args?: object) =>
      command === "estimate_project_bpm"
        ? Promise.reject("No tempo.")
        : Promise.resolve(answer(command, args as Record<string, unknown>)),
    );
    await open();
    expect(screen.getByRole("alert")).toBeVisible();
  });

  it("lists the facts, the import warnings and whose tempo it is", async () => {
    await open();
    const info = screen.getByRole("group", { name: "Song info" });
    for (const fact of [
      "44.1 kHz",
      "stereo",
      "-11.8 LUFS",
      "Imported Dec 12, 2026",
      "It was downmixed to stereo.",
      "Tempo estimated",
    ]) {
      expect(within(info).getByText(fact)).toBeVisible();
    }
  });

  it("shows the source's waveform until there are stems", async () => {
    unsplit();
    await open();
    expect(screen.getByRole("img", { name: "source waveform" })).toBeVisible();
    await press("Separate");
    await emit("job://stems", {
      jobId: "job-1",
      stage: "separation",
      tracks: [row("drums")],
    });
    expect(screen.queryByRole("img", { name: "source waveform" })).toBeNull();
    expect(screen.getByRole("img", { name: "Drums waveform" })).toBeVisible();
  });

  it("has nothing of the original to listen to, and no word on saving", async () => {
    await open();
    expect(screen.queryByRole("img", { name: "source waveform" })).toBeNull();
    expect(screen.queryByText(/^(Original|Separated|Saved)$/)).toBeNull();
  });
});

describe("New drums", () => {
  const area = (): HTMLElement => screen.getByText(/Drop a drum loop here/);
  /** Drops `path` in the middle of the drop area, or `aside` of it. */
  async function drop(path: string, aside = false): Promise<void> {
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
      left: 100,
      right: 300,
      top: 100,
      bottom: 200,
    } as DOMRect);
    const position = { x: aside ? 5 : 200, y: 150 };
    await act(async () => {
      drag.handlers.forEach((handler) => {
        handler({ payload: { type: "drop", paths: [path], position } });
      });
    });
  }

  it("is a drop area that says the tempo it takes, under Old drums", async () => {
    await open();
    expect(area()).toHaveTextContent(
      "Drop a drum loop here. It should be 83.3 to 84.9 BPM.",
    );
    const names = screen
      .getAllByRole("listitem")
      .map((li) => li.getAttribute("aria-label"));
    expect(names.slice(-3)).toEqual(["Music", "Old drums", "New drums"]);
    expect(
      screen.queryByRole("button", { name: "Adjust New drums" }),
    ).toBeNull();
  });

  it.each(["/x/break.wav", "/x/BREAK.AIFF", "/x/b.aif"])(
    "loads a dropped %s",
    async (path) => {
      await open();
      await drop(path);
      expect(calls("drum_loop_load")).toEqual([{ projectId: "song", path }]);
    },
  );

  it("takes no other file, and none dropped beside it", async () => {
    await open();
    await drop("/x/break.wav", true);
    expect(calls("drum_loop_load")).toEqual([]);
    await drop("/x/break.mp3");
    expect(calls("drum_loop_load")).toEqual([]);
    expect(screen.getByRole("alert")).toHaveTextContent("WAV or AIFF");
  });

  it("lights up under a file, but not while a loop is loading", async () => {
    await open();
    const lit = async (): Promise<boolean> => {
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
        left: 100,
        right: 300,
        top: 100,
        bottom: 200,
      } as DOMRect);
      await act(async () => {
        drag.handlers.forEach((handler) => {
          handler({ payload: { type: "over", position: { x: 200, y: 150 } } });
        });
      });
      return area().closest("[data-over]") !== null;
    };
    expect(await lit()).toBe(true);
    await drop("/x/break.wav");
    expect(await lit()).toBe(false);
  });

  it("chooses a file with the dialog", async () => {
    pick.mockResolvedValue("/x/break.wav");
    await open();
    await press("Choose a file");
    expect(calls("drum_loop_load")).toEqual([
      { projectId: "song", path: "/x/break.wav" },
    ]);
    expect(
      screen.getByRole("progressbar", { name: "Loop progress" }),
    ).toBeInTheDocument();
  });

  it("stays empty after a loop at another tempo, with the reason under it", async () => {
    await open();
    await drop("/x/break.wav");
    await emit("job://error", {
      jobId: "job-1",
      code: "E_LOOP_TEMPO",
      message: "This loop is 92 BPM.",
    });
    expect(area()).toBeInTheDocument();
    expect(screen.getByText("Tempo off")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("92 BPM");
    expect(button("Load another loop…")).toHaveClass("primary");
  });

  describe("with a loop", () => {
    beforeEach(() => {
      doc = { ...doc, tracks: [...doc.tracks, LOOP] };
    });
    const adjust = (): HTMLElement => button("Adjust New drums");
    const controls = (): HTMLElement | null =>
      screen.queryByRole("region", { name: "New drums controls" });

    it("keeps its controls and badges under Adjust", async () => {
      await open();
      expect(screen.queryByText(/Drop a drum loop here/)).toBeNull();
      expect(screen.getByText("break_84bpm")).toBeVisible();
      // On the row itself, once, open or not.
      await settle(1);
      expect(
        screen.getAllByRole("img", { name: "New drums waveform" }),
      ).toHaveLength(1);
      expect(controls()).toBeNull();
      expect(adjust()).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(adjust());
      expect(adjust()).toHaveAttribute("aria-expanded", "true");
      const inside = within(controls() as HTMLElement);
      for (const name of [
        "Load loop…",
        "Auto-align",
        "Remove loop",
        "Reset nudge",
      ])
        expect(inside.getByRole("button", { name })).toBeInTheDocument();
      expect(
        inside.getByRole("spinbutton", { name: "Loop nudge" }),
      ).toBeVisible();
      expect(
        inside.getByRole("radiogroup", { name: "Guide or loop" }),
      ).toBeVisible();
      expect(inside.getByText(/84\.2 BPM · 0\.1% off/)).toBeVisible();
      expect(inside.getByText("Locked · 90%")).toBeVisible();
      fireEvent.click(adjust());
      expect(controls()).toBeNull();
    });

    it("opens them for an uncertain alignment, and leaves them open when it is settled", async () => {
      const unsure = structuredClone(LOOP);
      if (unsure.drumLoop?.align) unsure.drumLoop.align.confidence = 0.2;
      if (unsure.drumLoop?.align) unsure.drumLoop.align.lagSec = 0.7;
      doc = { ...doc, tracks: [...doc.tracks.slice(0, 2), unsure] };
      await open();
      expect(controls()).toHaveTextContent("Couldn't lock reliably");
      doc = {
        ...doc,
        tracks: [...doc.tracks.slice(0, 2), LOOP],
        updatedAt: "r1",
      };
      fireEvent.click(button("Use lag +200 ms"));
      await settle(1);
      await emit("job://done", { jobId: "job-1", result: { applied: true } });
      await settle(1);
      expect(screen.queryByText(/Couldn't lock reliably/)).toBeNull();
      expect(controls()).not.toBeNull();
    });

    it("opens them for an uncertain alignment that was found on Mix", async () => {
      // The user's own placement: only the run's answer says that it is unsure.
      const placed = structuredClone(LOOP);
      if (placed.drumLoop?.align) {
        placed.drumLoop.align = {
          ...placed.drumLoop.align,
          confidence: 0.2,
          method: "manual",
        };
      }
      doc = { ...doc, tracks: [...doc.tracks.slice(0, 2), placed] };
      await open();
      expect(controls()).toBeNull();
      await press("Mix");
      await settle(1);
      await press("Adjust New drums");
      await press("Auto-align");
      await emit("job://done", { jobId: "job-1", result: { applied: false } });
      await settle(1);
      await press(/^Split/);
      expect(controls()).toHaveTextContent("Couldn't lock reliably");
    });

    it("opens them for an error, which the user can still close", async () => {
      await open();
      fireEvent.click(adjust());
      await press("Auto-align");
      fireEvent.click(adjust());
      expect(controls()).toBeNull();
      await emit("job://error", {
        jobId: "job-1",
        code: "E_ALIGN_FAILED",
        message: "It broke.",
      });
      expect(controls()).toHaveTextContent("It broke.");
      fireEvent.click(adjust());
      expect(controls()).toBeNull();
    });
  });
});

describe("names and roles (axe; contrast needs real layout)", () => {
  it("has no violation, with everything opened and the question asked", async () => {
    presets = [...BUILT_IN, MINE];
    doc = {
      ...doc,
      tracks: [track("no_drums", { pan: 0.2 }), track("drums.guide"), LOOP],
    };
    await open();
    document.querySelectorAll("details").forEach((d) => {
      d.open = true;
    });
    await press("Adjust New drums");
    await choose("Just split it");
    await press("Prepare");
    const { violations } = await axe.run(document.body, {
      rules: {
        "color-contrast": { enabled: false },
        region: { enabled: false },
      },
    });
    expect(
      violations.map((v) => [v.id, v.nodes.map((n) => n.html.slice(0, 120))]),
    ).toEqual([]);
  });
});
