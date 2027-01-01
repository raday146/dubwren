/** The Studio's screens (SPEC §5.2, §5.3): Library, a track's Split screen and Settings. */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import { APP_NAME } from "./appName";
import { formatChannels, formatDuration, formatLufs } from "./format";
import { contexts, FakeContext } from "./prep/fakeAudio";
import { wav } from "./prep/playbackHelpers";

const invoke = vi.hoisted(() => vi.fn());
const dragDrop = vi.hoisted(() => ({
  handler: undefined as undefined | ((event: { payload: unknown }) => void),
}));
/** The native file dialog; it resolves to the chosen path, or null when cancelled. */
const pick = vi.hoisted(() => vi.fn());
const events = vi.hoisted(
  () => new Map<string, Set<(e: { payload: unknown }) => void>>(),
);
vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  convertFileSrc: (path: string) => `asset://${path}`,
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: pick }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: (handler: (event: { payload: unknown }) => void) => {
      dragDrop.handler = handler;
      return Promise.resolve(() => undefined);
    },
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string, handler: (e: { payload: unknown }) => void) => {
    const handlers = events.get(name) ?? new Set();
    events.set(name, handlers.add(handler));
    return Promise.resolve(() => handlers.delete(handler));
  },
}));

function source(id: string, name: string): Record<string, unknown> {
  return {
    projectDir: `/p/${id}`,
    name,
    sr: 44_100,
    channels: 2,
    durationSec: 222,
    lufsI: -11.8,
    truePeakDbtp: -1.2,
    warnings: [],
    importedAt: Date.UTC(2026, 11, 12, 12),
    savedAt: Date.UTC(2026, 11, 13, 12),
    bpm: null,
    stemCount: null,
    hasGuide: false,
    hasDrumLoop: false,
    hasExports: false,
    peaks: null,
  };
}

const NIGHT = source("night-drive-1a2b3c", "Night Drive Sketch");
const RAIN = source("rain-4d5e6f", "Rain");

function file(name: string): Record<string, unknown> {
  return {
    name,
    wav: `/p/${name}.wav`,
    channels: 2,
    frames: 441_000,
    sampleRate: 44_100,
    peaks: [],
  };
}

const TRACKS = [
  {
    id: "drums",
    name: "drums",
    role: "main",
    label: null,
    muted: false,
    variant: "raw",
    raw: file("drums"),
    prepped: null,
  },
];

const PRESET = {
  id: "drum-replace",
  name: "Drum Replacement",
  description: "no_drums + guide",
  builtIn: true,
  separation: { model: "htdemucs" },
  params: {},
  outputs: [],
  derive: [],
};

let projects: Record<string, unknown>[] = [];

/** Answers every command the Studio sends while a test only looks around. */
function answer(command: string): Promise<unknown> {
  switch (command) {
    case "project_list":
      return Promise.resolve(projects);
    case "source_waveform":
      return Promise.resolve(file("source"));
    case "estimate_project_bpm":
      return Promise.resolve({ bpm: 84, confidence: 0.8, alternatives: [] });
    case "prep_list_presets":
      return Promise.resolve([PRESET]);
    case "prep_plan":
      return Promise.resolve({
        separation: { action: "run", model: "htdemucs", stemsKey: null },
        derive: [],
        outputs: [],
        presetHash: "h",
        estimatedSec: 1,
      });
    case "project_open":
      return Promise.resolve({
        schemaVersion: 7,
        updatedAt: "now",
        bpm: { value: 84, source: "estimated", firstBeatSec: 0 },
        tracks: [],
      });
    case "prep_run":
      return Promise.resolve({ jobId: "job-1" });
    case "engine_hello":
      return Promise.resolve({ version: "1.0.0" });
    case "import_dropped_file":
      return Promise.resolve(NIGHT);
    default:
      return Promise.resolve(null);
  }
}

beforeEach(() => {
  projects = [NIGHT, RAIN];
  contexts.length = 0;
  events.clear();
  dragDrop.handler = undefined;
  invoke.mockReset();
  invoke.mockImplementation(answer);
  pick.mockReset();
  vi.stubGlobal("AudioContext", FakeContext);
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) =>
      Promise.resolve({
        ok: true,
        status: 206,
        arrayBuffer: () =>
          Promise.resolve(url.endsWith(".wav") ? wav() : new ArrayBuffer(8)),
      }),
    ),
  );
});

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function studio(): Promise<void> {
  await act(async () => {
    render(<App />);
  });
}

async function press(name: string | RegExp): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
}

async function drop(path: string): Promise<void> {
  await vi.waitFor(() => expect(dragDrop.handler).toBeDefined());
  await act(async () => {
    dragDrop.handler?.({ payload: { type: "drop", paths: [path] } });
  });
}

async function emit(name: string, payload: unknown): Promise<void> {
  await act(async () => {
    events.get(name)?.forEach((handler) => {
      handler({ payload });
    });
  });
}

const title = (): string | null =>
  screen.getByRole("heading", { level: 1 }).textContent;

describe("Library", () => {
  it("comes first, and says what to do when there is nothing in it", async () => {
    projects = [];
    await studio();
    expect(title()).toBe(APP_NAME);
    expect(
      screen.getByText(/drop a wav, flac or mp3 here to start a new song/i),
    ).toBeVisible();
  });

  it("lists the projects in the order the core gives them", async () => {
    await studio();
    const names = within(screen.getByRole("list", { name: "Your songs" }))
      .getAllByRole("button", { name: /Night|Rain/ })
      .map((b) => b.querySelector("strong")?.textContent);
    expect(names).toEqual(["Night Drive Sketch", "Rain"]);
  });

  it("moves a song to the Trash only after a confirmation, then reads the list again", async () => {
    await studio();
    const ask = async (): Promise<void> => {
      await act(async () => {
        fireEvent.click(
          screen.getAllByRole("button", {
            name: "Delete song",
          })[1] as HTMLElement,
        );
      });
    };
    await ask();
    expect(
      screen.getByText(
        "Move “Rain” to the macOS Trash? The original file stays where it is.",
      ),
    ).toBeVisible();
    await press("Cancel");
    expect(screen.queryByText(/Trash\?/)).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith("project_trash", expect.anything());

    await ask();
    projects = [NIGHT];
    await press("Move to Trash");
    expect(invoke).toHaveBeenCalledWith("project_trash", {
      projectId: "rain-4d5e6f",
    });
    expect(screen.queryByRole("button", { name: /Rain/ })).toBeNull();
    expect(screen.queryByText(/Trash\?/)).toBeNull();
  });

  it("says that the exports in a song's folder go with it, also ones just made", async () => {
    await studio();
    const question = /Exports saved inside the song's folder go with it\./;
    await act(async () => {
      fireEvent.click(
        screen.getAllByRole("button", {
          name: "Delete song",
        })[1] as HTMLElement,
      );
    });
    expect(screen.queryByText(question)).toBeNull();
    projects = [NIGHT, { ...RAIN, hasExports: true }];
    // An export that another song started.
    await emit("job://done", { jobId: "job-7", result: {} });
    expect(screen.getByText(question)).toBeVisible();
  });

  it("keeps a song that could not be moved to the Trash, and says why", async () => {
    invoke.mockImplementation((command: string) =>
      command === "project_trash"
        ? Promise.reject("It could not be moved to the Trash: no permission")
        : answer(command),
    );
    await studio();
    await act(async () => {
      fireEvent.click(
        screen.getAllByRole("button", {
          name: "Delete song",
        })[1] as HTMLElement,
      );
    });
    await press("Move to Trash");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "“Rain” was not deleted. It could not be moved to the Trash: no permission",
    );
    expect(screen.getByRole("button", { name: /^Rain/ })).toBeVisible();
  });

  it("imports a dropped file and opens its Split screen", async () => {
    await studio();
    await drop("/music/Night Drive Sketch.wav");
    expect(invoke).toHaveBeenCalledWith("import_dropped_file", {
      path: "/music/Night Drive Sketch.wav",
    });
    expect(title()).toBe("Night Drive Sketch");
  });

  it.each([{ listed: [] }, { listed: [NIGHT] }])(
    "has Import a song as its primary action with $listed.length projects",
    async ({ listed }) => {
      projects = listed;
      await studio();
      expect(screen.getByRole("button", { name: "Import a song" })).toHaveClass(
        "primary",
      );
    },
  );

  it("imports the file chosen in the native dialog, as a drop does", async () => {
    pick.mockResolvedValue("/music/Night Drive Sketch.wav");
    await studio();
    await press("Import a song");
    // No extension filter: a drop takes any file with an audio stream, and so does this.
    expect(pick).toHaveBeenCalledWith();
    expect(invoke).toHaveBeenCalledWith("import_dropped_file", {
      path: "/music/Night Drive Sketch.wav",
    });
    expect(title()).toBe("Night Drive Sketch");
  });

  it("says why a chosen file was refused and stays put", async () => {
    pick.mockResolvedValue("/music/video.mp4");
    invoke.mockImplementation((command: string) =>
      command === "import_dropped_file"
        ? Promise.reject("This file has no audio stream.")
        : answer(command),
    );
    await studio();
    await press("Import a song");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "This file has no audio stream.",
    );
    expect(title()).toBe(APP_NAME);
  });

  it("changes nothing when the dialog is cancelled", async () => {
    pick.mockResolvedValue(null);
    await studio();
    await press("Import a song");
    expect(invoke).not.toHaveBeenCalledWith(
      "import_dropped_file",
      expect.anything(),
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(title()).toBe(APP_NAME);
  });

  it("says why a file was refused and stays put", async () => {
    invoke.mockImplementation((command: string) =>
      command === "import_dropped_file"
        ? Promise.reject("This file has no audio stream.")
        : answer(command),
    );
    await studio();
    await drop("/music/video.mp4");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "This file has no audio stream.",
    );
    expect(title()).toBe(APP_NAME);
  });

  /** An import that finishes only when the test says so. */
  function pendingImport(): {
    finish: (source: unknown) => Promise<void>;
    fail: (reason: string) => Promise<void>;
  } {
    let resolve: (source: unknown) => void = () => undefined;
    let reject: (reason: string) => void = () => undefined;
    const pending = new Promise((ok, no) => {
      resolve = ok;
      reject = no;
    });
    invoke.mockImplementation((command: string) =>
      command === "import_dropped_file" ? pending : answer(command),
    );
    return {
      finish: (source) => act(async () => resolve(source)),
      fail: (reason) => act(async () => reject(reason)),
    };
  }

  it("still reports a refused file after a detour through Settings", async () => {
    const job = pendingImport();
    await studio();
    await drop("/music/video.mp4");
    await press("Settings");
    await job.fail("This file has no audio stream.");
    await press("← Library");
    expect(screen.getByRole("alert")).toHaveTextContent("no audio stream");
  });

  it("does not yank you to an import that finished while you were elsewhere", async () => {
    projects = [];
    const job = pendingImport();
    await studio();
    await drop("/music/Night Drive Sketch.wav");
    await press("Settings");
    projects = [NIGHT];
    await job.finish(NIGHT);
    expect(title()).toBe("Settings");
    await press("← Library");
    expect(
      screen.getByRole("button", { name: /Night Drive Sketch/ }),
    ).toBeVisible();
  });

  it("takes drops only while it is showing", async () => {
    await studio();
    await press("Settings");
    await drop("/music/loop.wav");
    expect(invoke).not.toHaveBeenCalledWith(
      "import_dropped_file",
      expect.anything(),
    );
  });

  it("lights the drop box up while a file is over it", async () => {
    await studio();
    await vi.waitFor(() => expect(dragDrop.handler).toBeDefined());
    const box = screen.getByText(/drop a wav/i).closest("div");
    const drag = async (type: string): Promise<void> => {
      await act(async () => {
        dragDrop.handler?.({ payload: { type, paths: [] } });
      });
    };
    for (const end of ["leave", "drop"]) {
      await drag("enter");
      expect(box).toHaveAttribute("data-over");
      await drag("over");
      expect(box).toHaveAttribute("data-over");
      await drag(end);
      expect(box).not.toHaveAttribute("data-over");
    }
  });

  it("shows an empty Library as a friendly drop box, not while there are songs", async () => {
    await studio();
    expect(screen.queryByText("No songs here yet")).toBeNull();
    cleanup();
    projects = [];
    await studio();
    expect(screen.getByText("No songs here yet")).toBeVisible();
  });

  it("shows on a card its name, saved time, state, length and tempo, and reads them out", async () => {
    vi.setSystemTime(new Date(2026, 11, 24, 20, 0));
    projects = [
      {
        ...NIGHT,
        savedAt: new Date(2026, 11, 24, 18, 40).getTime(),
        bpm: 84.1,
        stemCount: 4,
        hasGuide: true,
        hasDrumLoop: true,
      },
      { ...RAIN, savedAt: new Date(2026, 11, 13).getTime() },
    ];
    await studio();
    const [night, rain] = within(
      screen.getByRole("list", { name: "Your songs" }),
    ).getAllByRole("button", { name: /Night|Rain/ });
    expect(night).toHaveAccessibleName(
      "Night Drive Sketch, Last saved today, 18:40, New drums in, ready to mix, 3:42, 84.1 BPM",
    );
    expect(night).toHaveTextContent("3:42 · 84.1 BPM");
    expect(rain).toHaveAccessibleName(
      "Rain, Last saved Dec 13, Not split yet, 3:42",
    );
  });

  it("draws a card's waveform from its peak file, and a flat line without one", async () => {
    projects = [{ ...NIGHT, peaks: "/p/night.4096.peaks" }, RAIN];
    const pairs = new Float32Array([-0.5, 0.5, -1, 1]);
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      arrayBuffer: () => Promise.resolve(pairs.buffer),
    } as Response);
    await studio();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "asset:///p/night.4096.peaks",
    );
    const line = (name: RegExp): string | null | undefined =>
      screen
        .getByRole("button", { name })
        .querySelector("path")
        ?.getAttribute("d");
    expect(line(/Night/)).toMatch(/^M2 2\.0V74\.0M7 /);
    expect(line(/Rain/)).toBe("M0 38H900");
  });

  it("opens a song on the screen where it was left, also after a restart", async () => {
    await studio();
    await press(/Night Drive Sketch/);
    await press("Mix");
    cleanup();
    await studio();
    await press(/Night Drive Sketch/);
    expect(screen.getByRole("button", { name: "Mix" })).toHaveAttribute(
      "aria-current",
      "step",
    );
    await press("← Library");
    await press(/Rain/);
    const current = screen
      .getAllByRole("button", { current: "step" })
      .map((b) => b.textContent);
    expect(current).toEqual(["1Split"]);
  });

  it("ignores a drag that is only hovering", async () => {
    await studio();
    await vi.waitFor(() => expect(dragDrop.handler).toBeDefined());
    await act(async () => {
      dragDrop.handler?.({ payload: { type: "over" } });
    });
    expect(invoke).not.toHaveBeenCalledWith(
      "import_dropped_file",
      expect.anything(),
    );
  });
});

describe("Split screen", () => {
  it("is titled with the track: its facts, the choices, then its waveform", async () => {
    await studio();
    await press(/Night Drive Sketch/);
    expect(title()).toBe("Night Drive Sketch");
    expect(invoke).toHaveBeenCalledWith("source_waveform", {
      projectId: "night-drive-1a2b3c",
    });
    const waveform = screen.getByRole("img", { name: "source waveform" });
    const facts = screen.getByRole("group", { name: "Song info" });
    const presets = screen.getByRole("region", {
      name: "What do you want to do with this track?",
    });
    for (const [first, second] of [
      [facts, presets],
      [presets, waveform],
    ] as const) {
      expect(first.compareDocumentPosition(second)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
    }
    for (const fact of [
      "44.1 kHz",
      "stereo",
      "-11.8 LUFS",
      "Imported Dec 12, 2026",
    ]) {
      expect(within(facts).getByText(fact)).toBeInTheDocument();
    }
    const header = within(screen.getByRole("banner"));
    expect(header.getByText("3:42")).toBeVisible();
    expect(header.getByRole("spinbutton", { name: /bpm/i })).toHaveValue(84);
  });

  it("shows the import's warnings", async () => {
    projects = [{ ...NIGHT, warnings: ["It was downmixed to stereo."] }];
    await studio();
    await press(/Night Drive Sketch/);
    expect(screen.getByText("It was downmixed to stereo.")).toBeVisible();
  });

  it("goes back to the Library", async () => {
    await studio();
    await press(/Night Drive Sketch/);
    await press("← Library");
    expect(title()).toBe(APP_NAME);
  });

  it("keeps following a running job while the Library is shown", async () => {
    await studio();
    await press(/Night Drive Sketch/);
    await vi.waitFor(() =>
      expect(screen.getByRole("button", { name: "Separate" })).toBeEnabled(),
    );
    await press("Separate");
    await press("← Library");
    await emit("job://progress", {
      jobId: "job-1",
      phase: "separating",
      pct: 40,
    });
    await press(/Night Drive Sketch/);
    expect(
      screen.getByRole("progressbar", { name: "Prep progress" }),
    ).toHaveAttribute("aria-valuenow", "40");
  });

  it("moves a song whose export is finished but not seen yet", async () => {
    invoke.mockImplementation((command: string) => {
      if (command === "prep_tracks")
        return Promise.resolve([{ ...TRACKS[0], prepped: file("drums") }]);
      if (command === "export_stems")
        return Promise.resolve({ jobId: "job-2" });
      return answer(command);
    });
    await studio();
    await press(/Night Drive Sketch/);
    await press("Export stems");
    await act(async () => {
      fireEvent.click(
        within(screen.getByRole("dialog")).getByRole("button", {
          name: "Export",
        }),
      );
    });
    const result = { files: ["drums.wav"], manifest: "m", dir: "d" };
    await emit("job://done", { jobId: "job-2", result });
    await press("← Library");
    await act(async () => {
      fireEvent.click(
        screen.getAllByRole("button", {
          name: "Delete song",
        })[0] as HTMLElement,
      );
    });
    await press("Move to Trash");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(invoke).toHaveBeenCalledWith("project_trash", {
      projectId: "night-drive-1a2b3c",
    });
  });

  it("shows a job's outcome on the card when it finishes over the Library", async () => {
    await studio();
    await press(/Night Drive Sketch/);
    await vi.waitFor(() =>
      expect(screen.getByRole("button", { name: "Separate" })).toBeEnabled(),
    );
    await press("Separate");
    await press("← Library");
    expect(screen.queryByText("Split into 4 stems")).toBeNull();
    projects = [{ ...NIGHT, stemCount: 4 }, RAIN];
    await emit("job://done", { jobId: "job-1", result: { tracks: [] } });
    expect(await screen.findByText("Split into 4 stems")).toBeVisible();
  });

  it("reads the list again when a song's save lands after the Library opened", async () => {
    let opened: (doc: unknown) => void = () => undefined;
    invoke.mockImplementation((command: string) =>
      command === "project_open"
        ? new Promise((resolve) => {
            opened = resolve;
          })
        : answer(command),
    );
    await studio();
    await press(/Night Drive Sketch/);
    await press("← Library");
    projects = [{ ...NIGHT, bpm: 91.5 }, RAIN];
    expect(screen.queryByText(/91.5 BPM/)).toBeNull();
    await act(async () => {
      opened({ schemaVersion: 7, updatedAt: "now", tracks: [] });
    });
    expect(await screen.findByText(/91.5 BPM/)).toBeVisible();
  });

  it("keeps following a running job when another project is opened", async () => {
    await studio();
    await press(/Night Drive Sketch/);
    await vi.waitFor(() =>
      expect(screen.getByRole("button", { name: "Separate" })).toBeEnabled(),
    );
    await press("Separate");
    await press("← Library");
    await press(/Rain/);
    await emit("job://progress", {
      jobId: "job-1",
      phase: "separating",
      pct: 40,
    });
    expect(screen.queryByRole("progressbar")).toBeNull();
    await press("← Library");
    await press(/Night Drive Sketch/);
    expect(
      screen.getByRole("progressbar", { name: "Prep progress" }),
    ).toHaveAttribute("aria-valuenow", "40");
  });

  it("keeps the primary action on the main button, with Export beside it", async () => {
    const prepped = TRACKS.map((t) => ({ ...t, prepped: file("drums.prep") }));
    invoke.mockImplementation((command: string) =>
      command === "prep_tracks" ? Promise.resolve(prepped) : answer(command),
    );
    await studio();
    await press(/Night Drive Sketch/);
    expect(
      screen.getByRole("button", { name: "Export stems" }),
    ).not.toHaveClass("primary");
    // The button gets its full label once the plan is in.
    await vi.waitFor(() =>
      expect(screen.getByRole("button", { name: "Separate" })).toHaveClass(
        "primary",
      ),
    );
  });

  it("gives the primary action to an error's fix, wherever it is", async () => {
    invoke.mockImplementation((command: string) => {
      if (command === "source_waveform") return Promise.reject("No peaks.");
      return answer(command);
    });
    await studio();
    await press(/Night Drive Sketch/);
    expect(screen.getByRole("alert")).toHaveTextContent("No peaks.");
    expect(
      screen.getByRole("button", { name: /^(Separate|Prepare)$/ }),
    ).not.toHaveClass("primary");
    expect(screen.getByRole("button", { name: "Try again" })).toHaveClass(
      "primary",
    );
    invoke.mockImplementation(answer);
    await press("Try again");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      screen.getByRole("img", { name: "source waveform" }),
    ).toBeInTheDocument();
  });

  it("stops the stems when the screen is left", async () => {
    invoke.mockImplementation((command: string) =>
      command === "prep_tracks" ? Promise.resolve(TRACKS) : answer(command),
    );
    await studio();
    await press(/Night Drive Sketch/);
    await press("Play");
    await press("← Library");
    expect(contexts[0]?.sources[0]?.stop).toHaveBeenCalled();
  });

  it("starts afresh for another track", async () => {
    invoke.mockImplementation((command: string) =>
      command === "prep_tracks" ? Promise.resolve(TRACKS) : answer(command),
    );
    await studio();
    await press(/Night Drive Sketch/);
    await press("← Library");
    await press(/Rain/);
    expect(title()).toBe("Rain");
    expect(screen.getAllByRole("region", { name: "Stems" })).toHaveLength(1);
  });
});

describe("an export left running", () => {
  const prepped = TRACKS.map((t) => ({ ...t, prepped: file("drums.prep") }));
  const dir = "/p/night-drive-1a2b3c/renders/exports/stems/take1";

  beforeEach(() => {
    invoke.mockImplementation((command: string) => {
      if (command === "prep_tracks") return Promise.resolve(prepped);
      if (command === "export_stems")
        return Promise.resolve({ jobId: "exp-1" });
      return answer(command);
    });
  });

  /** Starts an export of Night Drive, closes its dialog and goes to the Library. */
  async function startAndLeave(): Promise<void> {
    await studio();
    await press(/Night Drive Sketch/);
    await press("Export stems");
    // The step in the header has the same name.
    const dialog = within(screen.getByRole("dialog"));
    await act(async () => {
      fireEvent.click(dialog.getByRole("button", { name: "Export" }));
    });
    await press("Close");
    await press("← Library");
  }

  const progress = (pct: number): Promise<void> =>
    emit("job://progress", { jobId: "exp-1", kind: "export", pct });

  it("still shows its progress on return, also after another project", async () => {
    await startAndLeave();
    await press(/Rain/);
    await progress(40);
    // The only notice is Night Drive's, on its hidden screen: Rain's has no export.
    expect(screen.getByText("Exporting… 40%")).not.toBeVisible();
    await press("Export stems");
    expect(screen.queryByRole("progressbar")).toBeNull();
    await press("Cancel");
    await press("← Library");
    await press(/Night Drive Sketch/);
    expect(screen.getByText("Exporting… 40%")).toBeVisible();
    await press("Export stems");
    expect(
      screen.getByRole("progressbar", { name: "Export progress" }),
    ).toHaveAttribute("aria-valuenow", "40");
  });

  it.each([
    [
      "finished",
      "job://done",
      { result: { files: ["/a.wav"], manifest: "/m.json", dir } },
      "Export finished.",
    ],
    [
      "failed",
      "job://error",
      { message: "drums.wav is missing" },
      "Export failed: drums.wav is missing",
    ],
  ])(
    "shows on return that it %s while the project was not showing",
    async (_how, event, payload, notice) => {
      await startAndLeave();
      await press(/Rain/);
      await emit(event, { jobId: "exp-1", ...payload });
      // The only notice is Night Drive's, on its hidden screen: Rain's has none.
      expect(screen.getByText(notice)).not.toBeVisible();
      await press("← Library");
      await press(/Night Drive Sketch/);
      expect(screen.getByText(notice)).toBeVisible();
      await press("Export stems");
      if (event === "job://done") {
        await press("Show in Finder");
        expect(invoke).toHaveBeenCalledWith("export_show_in_finder", {
          projectId: "night-drive-1a2b3c",
          dir,
        });
      } else {
        expect(screen.getByRole("alert")).toHaveTextContent(
          "drums.wav is missing",
        );
      }
    },
  );

  it("can still be cancelled after returning", async () => {
    await startAndLeave();
    await press(/Rain/);
    await press("← Library");
    await press(/Night Drive Sketch/);
    await press("Export stems");
    await press("Cancel export");
    expect(invoke).toHaveBeenCalledWith("job_cancel", { jobId: "exp-1" });
  });
});

describe("formatting", () => {
  it("formats durations as m:ss and h:mm:ss", () => {
    expect(formatDuration(185.4)).toBe("3:05");
    expect(formatDuration(1800)).toBe("30:00");
    expect(formatDuration(3725)).toBe("1:02:05");
  });

  it("shows a dash for loudness that could not be measured", () => {
    expect(formatLufs(null)).toBe("—");
    expect(formatLufs(-14.26)).toBe("-14.3 LUFS");
  });

  it("names mono and stereo", () => {
    expect([1, 2, 6].map(formatChannels)).toEqual([
      "mono",
      "stereo",
      "6 channels",
    ]);
  });
});

/**
 * Canvases that go blank for the reasons ours did: setting a size wipes one, and the app's
 * WKWebView does not show a GPU canvas (no `willReadFrequently`) redrawn by a ResizeObserver,
 * which fires as soon as it starts observing. jsdom paints nothing, so bars are counted.
 */
function webkitCanvases(): (canvas: Element) => boolean {
  const bars = new WeakMap<Element, number>();
  const gpu = new WeakSet<Element>();
  const unshown = new WeakSet<Element>();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    function (this: HTMLCanvasElement, _: string, options?: unknown) {
      const settings = options as CanvasRenderingContext2DSettings | undefined;
      if (!settings?.willReadFrequently) gpu.add(this);
      return {
        fillStyle: "",
        fillRect: () => bars.set(this, (bars.get(this) ?? 0) + 1),
      } as unknown as CanvasRenderingContext2D;
    } as HTMLCanvasElement["getContext"],
  );
  for (const side of ["width", "height"] as const) {
    vi.spyOn(HTMLCanvasElement.prototype, side, "set").mockImplementation(
      function (this: HTMLCanvasElement, value: number) {
        this.setAttribute(side, String(value));
        bars.delete(this);
      },
    );
  }
  vi.stubGlobal(
    "ResizeObserver",
    class {
      callback: () => void;
      constructor(callback: () => void) {
        this.callback = callback;
      }
      observe(canvas: Element): void {
        this.callback();
        if (gpu.has(canvas)) unshown.add(canvas);
      }
      disconnect(): void {}
    },
  );
  return (canvas) => !unshown.has(canvas) && (bars.get(canvas) ?? 0) > 0;
}

describe("waveforms", () => {
  it("show on every stem, after a resize redraw too", async () => {
    const shows = webkitCanvases();
    const drawable = (name: string): Record<string, unknown> => ({
      ...file(name),
      peaks: [{ spp: 256, path: `/p/${name}.256.peaks` }],
    });
    const stems = ["drums", "bass", "vocals", "other"].map((name) => ({
      ...TRACKS[0],
      id: name,
      name,
      raw: drawable(name),
    }));
    invoke.mockImplementation((command: string) => {
      if (command === "prep_tracks") return Promise.resolve(stems);
      return answer(command);
    });
    // One [min, max] pair for each of two channels.
    const peaks = new Float32Array([-0.5, 0.5, -0.5, 0.5]).buffer;
    vi.stubGlobal("fetch", () =>
      Promise.resolve({ arrayBuffer: () => Promise.resolve(peaks) }),
    );

    await studio();
    await press(/Night Drive Sketch/);

    await vi.waitFor(() => {
      const canvases = screen.getAllByRole("img", { name: / waveform$/ });
      expect(canvases).toHaveLength(4);
      const blank = canvases.filter((canvas) => !shows(canvas));
      expect(blank.map((c) => c.getAttribute("aria-label"))).toEqual([]);
    });
  });
});
