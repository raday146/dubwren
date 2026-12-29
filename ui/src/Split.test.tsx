import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PrimaryScope } from "./primary";
import Split, { nextLowerMemory, projectIdOf } from "./Split";
import type {
  AppliedPrep,
  PrepPlan,
  PrepPreset,
  PrepTrack,
  TrackFile,
} from "./prep/types";

const invoke = vi.hoisted(() => vi.fn());
const handlers = vi.hoisted(
  () => new Map<string, Set<(e: { payload: unknown }) => void>>(),
);
vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  convertFileSrc: (path: string) => `asset://${path}`,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string, handler: (e: { payload: unknown }) => void) => {
    const all = handlers.get(name) ?? new Set();
    handlers.set(name, all.add(handler));
    return Promise.resolve(() => all.delete(handler));
  },
}));

const PROJECT = "/Users/me/Music/Dubwren/Projects/loop-1a2b3c";

const RAW: PrepPreset = {
  id: "raw",
  version: "1.0.0",
  name: "Raw Stems",
  description: "The four separated stems, unprocessed.",
  builtIn: true,
  separation: { model: "htdemucs", needs: ["drums"] },
  outputs: [{ stem: "drums", role: "main", chain: [] }],
};

const DRUMS: PrepPreset = {
  id: "drum-replace-prep",
  version: "1.0.0",
  name: "Drum Replacement Prep",
  description: "Removes the AI drums.",
  builtIn: true,
  separation: { model: "htdemucs", needs: ["drums"] },
  derive: [{ name: "no_drums", method: "minus" }],
  outputs: [
    { stem: "no_drums", role: "main", chain: [{ op: "highpass" }] },
    { stem: "drums", role: "guide", chain: [] },
  ],
  params: {
    warmth: {
      label: "Tape warmth",
      targets: [{ pointer: "/outputs/0/chain/0/mixPct" }],
      kind: "number",
      min: 0,
      max: 60,
      step: 5,
      unit: "%",
      default: 20,
    },
  },
};

const RUN_PLAN: PrepPlan = {
  separation: {
    action: "run",
    model: "htdemucs",
    stemCount: 4,
    stemsKey: null,
  },
  derive: [],
  outputs: [{ stem: "drums", role: "main", cached: false }],
  presetHash: "ab",
  estimatedSec: 3,
};

const REUSE_PLAN: PrepPlan = {
  ...RUN_PLAN,
  separation: { action: "reuse", model: "htdemucs", stemsKey: "k" },
};

function file(name: string): TrackFile {
  return {
    name,
    wav: `${PROJECT}/stems/htdemucs-ab/${name}.wav`,
    channels: 2,
    frames: 441_000,
    sampleRate: 44_100,
    peaks: [256, 1024, 4096].map((spp) => ({
      spp,
      path: `${PROJECT}/cache/peaks/${name}.${String(spp)}.peaks`,
    })),
  };
}

function row(stem: string, prepped: boolean): PrepTrack {
  return {
    id: stem,
    name: stem,
    role: "main",
    label: null,
    muted: false,
    variant: prepped ? "prepped" : "raw",
    raw: file(stem),
    prepped: prepped ? file(`${stem}.prepped`) : null,
    lufsI: { raw: null, prepped: null },
  };
}

let plan: PrepPlan;
let lastTracks: PrepTrack[] | null;
/** What the core says made the project's stems (`prep_applied`). */
let lastApplied: AppliedPrep | null;

function commands(): string[] {
  return invoke.mock.calls.map(([command]) => command as string);
}

async function emit(name: string, payload: unknown): Promise<void> {
  await vi.waitFor(() => {
    expect(handlers.has(name)).toBe(true);
  });
  await act(async () => {
    handlers.get(name)?.forEach((handler) => {
      handler({ payload });
    });
  });
}

/** Renders the screen and presses the run button once the plan has arrived. */
async function start(): Promise<void> {
  render(<Split projectDir={PROJECT} />, { wrapper: PrimaryScope });
  await vi.waitFor(() => {
    expect(handlers.size).toBe(4);
  });
  const run = await screen.findByRole("button", {
    name: /^(Separate|Prepare)$/,
  });
  await vi.waitFor(() => {
    expect(run).toBeEnabled();
  });
  fireEvent.click(run);
}

const failed = (over: object = {}): object => ({
  jobId: "sep-1",
  code: "E_SEP_FAILED",
  message: "Separation failed.",
  retryable: true,
  ...over,
});

describe("Split", () => {
  beforeEach(() => {
    handlers.clear();
    plan = RUN_PLAN;
    lastTracks = null;
    lastApplied = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve({
          arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
        }),
      ),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      fillRect: vi.fn(),
      clearRect: vi.fn(),
      fillStyle: "",
    } as unknown as CanvasRenderingContext2D);
    invoke.mockReset();
    invoke.mockImplementation((command: string, args: AppliedPrep) => {
      switch (command) {
        case "prep_applied":
          return Promise.resolve(lastApplied);
        case "prep_list_presets":
          return Promise.resolve([RAW, DRUMS]);
        case "prep_plan":
          return Promise.resolve(plan);
        case "prep_tracks":
          return Promise.resolve(lastTracks);
        case "prep_run":
          lastApplied = { ...args, presetVersion: "1.0.0" };
          return Promise.resolve({ jobId: "sep-1" });
        case "export_stems":
          return Promise.resolve({ jobId: "exp-1" });
        default:
          return Promise.resolve(undefined);
      }
    });
  });

  it("runs the chosen preset for the project folder's id", async () => {
    await start();
    expect(invoke).toHaveBeenCalledWith("prep_run", {
      projectId: "loop-1a2b3c",
      presetId: "raw",
      params: {},
      quality: "standard",
      advanced: undefined,
    });
  });

  it("shows real, weighted progress with its phase and a Cancel button", async () => {
    await start();
    await emit("job://progress", {
      jobId: "sep-1",
      kind: "prep",
      phase: "separating",
      pct: 42,
    });
    expect(screen.getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "42",
    );
    expect(screen.getByText("Separating…")).toBeInTheDocument();
    await emit("job://progress", {
      jobId: "sep-1",
      kind: "prep",
      phase: "deriving",
      pct: 86,
    });
    expect(screen.getByText("Deriving…")).toBeInTheDocument();
    await emit("job://progress", {
      jobId: "sep-1",
      kind: "prep",
      phase: "prepping",
      pct: 95,
    });
    expect(screen.getByText("Preparing…")).toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "95",
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(invoke).toHaveBeenCalledWith("job_cancel", { jobId: "sep-1" });
  });

  it("ignores events from other jobs", async () => {
    await start();
    await emit("job://progress", {
      jobId: "sep-9",
      kind: "prep",
      phase: "separating",
      pct: 80,
    });
    expect(screen.queryByRole("progressbar")).not.toHaveAttribute(
      "aria-valuenow",
      "80",
    );
  });

  /** `prep_run` replies only when the returned function is called. */
  function holdRunReply(): () => Promise<void> {
    let reply = (): void => undefined;
    const usual = invoke.getMockImplementation();
    invoke.mockImplementation((command: string) =>
      command === "prep_run"
        ? new Promise((resolve) => {
            reply = () => resolve({ jobId: "sep-1" });
          })
        : usual?.(command),
    );
    return () =>
      act(async () => {
        reply();
      });
  }

  it("ignores another job's events that arrive before its job id is known", async () => {
    const reply = holdRunReply();
    await start();
    await emit("job://stems", {
      jobId: "sep-9",
      stage: "separation",
      tracks: [row("drums", false)],
    });
    await emit("job://done", { jobId: "sep-9", result: { cached: false } });
    await reply();
    expect(screen.queryByRole("listitem", { name: "Drums" })).toBeNull();
    expect(screen.queryByText(/Stems ready/)).toBeNull();
    expect(screen.getByRole("progressbar")).toBeInTheDocument();
  });

  it("keeps its own events that arrive before the job id is known", async () => {
    const reply = holdRunReply();
    await start();
    await emit("job://stems", {
      jobId: "sep-1",
      stage: "separation",
      tracks: [row("drums", false)],
    });
    await emit("job://done", { jobId: "sep-1", result: { cached: false } });
    await reply();
    expect(screen.getByRole("listitem", { name: "Drums" })).toBeInTheDocument();
    expect(screen.getByText(/Stems ready/)).toBeInTheDocument();
  });

  it("makes each stage's stems playable as soon as they arrive", async () => {
    await start();
    await emit("job://progress", {
      jobId: "sep-1",
      kind: "prep",
      phase: "deriving",
      pct: 86,
    });
    await emit("job://stems", {
      jobId: "sep-1",
      stage: "separation",
      tracks: [row("drums", false)],
    });
    expect(screen.getByRole("listitem", { name: "Drums" })).toBeInTheDocument();
    expect(screen.getByRole("progressbar")).toBeInTheDocument(); // still running

    await emit("job://stems", {
      jobId: "sep-1",
      stage: "derive",
      tracks: [row("no_drums", false), row("drums", false)],
    });
    expect(screen.getByRole("listitem", { name: "Music" })).toBeInTheDocument();
  });

  it("after the run: the prepped stems, each with a Raw / Prep toggle", async () => {
    await start();
    await emit("job://done", {
      jobId: "sep-1",
      result: {
        cached: false,
        stemsDir: `${PROJECT}/stems/htdemucs-ab`,
        tracks: [
          row("no_drums", true),
          {
            ...row("drums", true),
            id: "drums.guide",
            label: "guide",
            muted: true,
          },
        ],
      },
    });
    expect(screen.getByText(/Stems ready/)).toBeInTheDocument();
    expect(screen.getByRole("listitem", { name: "Music" })).toBeInTheDocument();
    const guide = screen.getByRole("listitem", { name: "Old drums" });
    expect(guide).toHaveTextContent("Guide, silent");
    expect(screen.getAllByRole("radio", { name: "Raw" })).toHaveLength(2);
    expect(screen.getAllByRole("radio", { name: "Prep" })).toHaveLength(2);
  });

  it("offers Export stems once prepped files exist, and opens the dialog for them", async () => {
    await start();
    expect(screen.queryByRole("button", { name: "Export stems" })).toBeNull();
    await emit("job://done", {
      jobId: "sep-1",
      result: {
        cached: false,
        linkedGainDb: -0.8,
        tracks: [row("no_drums", true)],
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Export stems" }));
    const dialog = screen.getByRole("dialog", { name: "Export stems" });
    expect(dialog).toHaveTextContent("Export stems — Just split it 1.0.0");
    expect(dialog).toHaveTextContent("Linked gain applied: -0.8 dB");
  });

  it("does not take an export job's events for its own prep run", async () => {
    lastTracks = [row("no_drums", true)];
    render(<Split projectDir={PROJECT} />, { wrapper: PrimaryScope });
    await screen.findByRole("button", { name: "Export stems" });
    await emit("job://progress", {
      jobId: "sep-7",
      kind: "export",
      phase: "writing",
      pct: 40,
    });
    await emit("job://done", { jobId: "sep-7", result: { files: [] } });
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByText(/Stems ready/)).toBeNull();
  });

  it("keeps following an export when a new prep run replaces the stems", async () => {
    lastTracks = [row("no_drums", true)];
    render(<Split projectDir={PROJECT} />, { wrapper: PrimaryScope });
    fireEvent.click(
      await screen.findByRole("button", { name: "Export stems" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    const run = screen.getByRole("button", { name: /^(Separate|Prepare)$/ });
    await vi.waitFor(() => {
      expect(run).toBeEnabled();
    });
    fireEvent.click(run);
    await emit("job://done", {
      jobId: "exp-1",
      result: { files: ["/a.wav"], manifest: "/m.json", dir: "/x" },
    });
    // The new run has no stems yet, and may never have any.
    await emit("job://error", { jobId: "sep-1", code: "E_JOB_CANCELLED" });
    expect(screen.getByText("Export finished.")).toBeInTheDocument();
  });

  it("changing the preset or a knob after the run only plans, it never runs a job", async () => {
    plan = REUSE_PLAN;
    await start();
    await emit("job://done", {
      jobId: "sep-1",
      result: { cached: false, tracks: [row("drums", true)] },
    });
    invoke.mockClear();

    fireEvent.click(screen.getByRole("radio", { name: "Replace the drums" }));
    fireEvent.change(
      await screen.findByRole("slider", { name: "Tape warmth" }),
      {
        target: { value: "40" },
      },
    );
    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("prep_plan", {
        projectId: "loop-1a2b3c",
        presetId: "drum-replace-prep",
        params: { warmth: 40 },
        quality: "standard",
      });
    });
    expect(screen.getByText(/Reusing stems ✓/)).toBeInTheDocument();
    for (const command of commands()) {
      expect(["prep_plan", "prep_list_presets"]).toContain(command);
    }
    // Stems exist, so the button prepares again; it never offers to separate.
    expect(screen.getByRole("button", { name: "Prepare" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Separate" })).toBeNull();
  });

  it("shows the tracks of the last run when the screen opens", async () => {
    lastTracks = [row("no_drums", true)];
    render(<Split projectDir={PROJECT} />, { wrapper: PrimaryScope });
    expect(
      await screen.findByRole("listitem", { name: "Music" }),
    ).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith("prep_tracks", {
      projectId: "loop-1a2b3c",
    });
  });

  describe("once there are stems", () => {
    const press = (name: string): void => {
      fireEvent.click(screen.getByRole("button", { name }));
    };

    async function reopen(): Promise<void> {
      lastTracks = [row("no_drums", true)];
      lastApplied = {
        presetId: "drum-replace-prep",
        presetVersion: "1.0.0",
        quality: "high",
        params: { warmth: 40 },
      };
      render(<Split projectDir={PROJECT} />, { wrapper: PrimaryScope });
      await screen.findByRole("radio", { name: "Just split it" });
      await vi.waitFor(() => {
        expect(
          screen.getByRole("radio", { name: "High quality" }),
        ).toBeChecked();
      });
    }

    it("shows what made them: the card, the quality and the knobs", async () => {
      await reopen();
      expect(
        screen.getByRole("radio", { name: "Replace the drums" }),
      ).toBeChecked();
      expect(screen.getByRole("slider", { name: "Tape warmth" })).toHaveValue(
        "40",
      );
    });

    it("names the preset in the export dialog, and its id in file names", async () => {
      await reopen();
      press("Export stems");
      const dialog = screen.getByRole("dialog", { name: "Export stems" });
      await vi.waitFor(() => {
        expect(dialog).toHaveTextContent(
          "Export stems — Replace the drums 1.0.0",
        );
      });
      expect(dialog).toHaveTextContent(
        "loop-1a2b3c_no_drums_drum-replace-prep.wav",
      );
    });

    it.each(["E_JOB_CANCELLED", "E_SEP_FAILED"])(
      "never names the previous run's preset for a new run's stems (%s)",
      async (code) => {
        await reopen();
        const inUse = (): HTMLElement | null =>
          screen.queryByText("In use now.");
        fireEvent.click(screen.getByRole("radio", { name: "Just split it" }));
        expect(inUse()).not.toBeNull();
        const run = screen.getByRole("button", {
          name: /^(Separate|Prepare)$/,
        });
        await vi.waitFor(() => {
          expect(run).toBeEnabled();
        });
        const saved = lastApplied;
        fireEvent.click(run);
        // Until the run succeeds the core still has the previous record.
        lastApplied = saved;
        await emit("job://stems", {
          jobId: "sep-1",
          stage: "separation",
          tracks: [row("drums", false)],
        });
        expect(inUse()).toBeNull();
        await emit("job://error", {
          jobId: "sep-1",
          code,
          message: "stopped",
          retryable: true,
        });
        expect(inUse()).toBeNull();
        expect(
          screen.getByRole("radio", { name: "Just split it" }),
        ).toBeChecked();
      },
    );

    it("goes by the id when the preset is gone, and keeps the panel usable", async () => {
      lastTracks = [row("no_drums", true)];
      lastApplied = {
        presetId: "my-deleted-preset",
        presetVersion: "1.0.0",
        quality: "high",
        params: {},
      };
      render(<Split projectDir={PROJECT} />, { wrapper: PrimaryScope });
      expect(
        await screen.findByText(/my-deleted-preset · High quality/),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("radio", { name: "Just split it" }),
      ).toBeChecked();
    });
  });

  it("offers a lower-memory retry after an out-of-memory error, then the CPU", async () => {
    await start();
    await emit("job://error", {
      jobId: "sep-1",
      code: "E_SEP_OOM",
      message: "Separation ran out of memory.",
      retryable: true,
    });
    expect(screen.getByRole("alert")).toHaveTextContent("ran out of memory");
    invoke.mockClear();
    fireEvent.click(
      screen.getByRole("button", { name: "Retry with lower memory use" }),
    );
    expect(invoke).toHaveBeenLastCalledWith("prep_run", {
      projectId: "loop-1a2b3c",
      presetId: "raw",
      params: {},
      quality: "standard",
      advanced: { segment: 7 },
    });
    await emit("job://error", {
      jobId: "sep-1",
      code: "E_SEP_OOM",
      message: "again",
      retryable: true,
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Retry with lower memory use" }),
    );
    expect(invoke).toHaveBeenLastCalledWith("prep_run", {
      projectId: "loop-1a2b3c",
      presetId: "raw",
      params: {},
      quality: "standard",
      advanced: { segment: 7, device: "cpu" },
    });
  });

  describe("Advanced (overlap, shifts)", () => {
    const set = (name: string, value: string): void => {
      fireEvent.change(screen.getByRole("slider", { name }), {
        target: { value },
      });
    };

    async function ready(): Promise<HTMLElement> {
      render(<Split projectDir={PROJECT} />, { wrapper: PrimaryScope });
      const run = await screen.findByRole("button", {
        name: /^(Separate|Prepare)$/,
      });
      await vi.waitFor(() => {
        expect(run).toBeEnabled();
      });
      return run;
    }

    /** A change asks for a new plan; the run button waits for it. */
    async function click(run: HTMLElement): Promise<void> {
      await vi.waitFor(() => {
        expect(run).toBeEnabled();
      });
      fireEvent.click(run);
    }

    function sentAdvanced(): unknown {
      const calls = invoke.mock.calls.filter(([c]) => c === "prep_run");
      return (calls.at(-1)?.[1] as { advanced?: unknown }).advanced;
    }

    it("is collapsed by default, showing SPEC §4.3's defaults", async () => {
      await ready();
      const summary = screen.getByText("Advanced (overlap, shifts)");
      expect(summary.closest("details")).not.toHaveAttribute("open");
      expect(screen.getByRole("slider", { name: "Overlap" })).toHaveValue(
        "0.25",
      );
      expect(screen.getByRole("slider", { name: "Shifts" })).toHaveValue("0");
    });

    it("sends the changed values with the run", async () => {
      const run = await ready();
      set("Overlap", "0.1");
      set("Shifts", "2");
      await click(run);
      expect(sentAdvanced()).toEqual({ overlap: 0.1, shifts: 2 });
    });

    // Stems made with other values are only left for a new separation when a value is asked
    // for, so "the default" has to be askable.
    it("sends a value put back to its default, once it was set", async () => {
      const run = await ready();
      set("Overlap", "0.1");
      set("Overlap", "0.25");
      await click(run);
      expect(sentAdvanced()).toEqual({ overlap: 0.25 });
    });

    it("plans with the values, and says what made the current stems", async () => {
      await ready();
      set("Overlap", "0.5");
      await vi.waitFor(() => {
        const plans = invoke.mock.calls.filter(([c]) => c === "prep_plan");
        expect(plans.at(-1)?.[1]).toMatchObject({
          advanced: { overlap: 0.5 },
        });
      });
    });

    it("keeps the values through both lower-memory retries", async () => {
      const run = await ready();
      set("Shifts", "2");
      await click(run);
      const outOfMemory = {
        jobId: "sep-1",
        code: "E_SEP_OOM",
        message: "Separation ran out of memory.",
        retryable: true,
      };
      const retry = { name: "Retry with lower memory use" };
      await emit("job://error", outOfMemory);
      fireEvent.click(screen.getByRole("button", retry));
      expect(sentAdvanced()).toEqual({ shifts: 2, segment: 7 });
      await emit("job://error", outOfMemory);
      fireEvent.click(screen.getByRole("button", retry));
      expect(sentAdvanced()).toEqual({ shifts: 2, segment: 7, device: "cpu" });
    });
  });

  const runs = (): unknown[] =>
    invoke.mock.calls
      .filter(([command]) => command === "prep_run")
      .map(([, args]) => args as unknown);

  it("Try again re-runs the last request, lower-memory flags and all", async () => {
    await start();
    await emit("job://error", failed({ code: "E_SEP_OOM" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Retry with lower memory use" }),
    );
    await emit("job://error", failed());
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(runs()).toHaveLength(3);
    expect(runs()[2]).toEqual(runs()[1]);
    expect(screen.getByRole("progressbar")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("gives the screen one primary action while it shows an error", async () => {
    await start();
    await emit("job://error", failed());
    expect(document.querySelectorAll("button.primary")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Try again" })).toHaveClass(
      "primary",
    );
  });

  it.each([
    ["E_SEP_DECODE", /import the track again/],
    ["E_SEP_NO_SOURCE", /import the track again/],
    ["E_SEP_BAD_REQUEST", /Separation failed\./],
  ])(
    "%s, which a retry cannot fix, says what to do and can be dismissed",
    async (code, sentence) => {
      await start();
      await emit("job://error", failed({ code, retryable: false }));
      expect(screen.getByRole("alert")).toHaveTextContent(sentence);
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      const dismiss = screen.getByRole("button", { name: "Dismiss" });
      expect(dismiss).toHaveClass("primary");
      fireEvent.click(dismiss);
      expect(screen.queryByRole("alert")).toBeNull();
    },
  );

  it("puts diagnostics on the clipboard with no home folder in them", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(() =>
      Promise.resolve(),
    );
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await start();
    await emit(
      "job://error",
      failed({
        details:
          'File "/Users/me/demucs-env/lib/x.py"\ncannot open /Users/John Smith: denied',
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy diagnostics" }));
    expect(await screen.findByText("Copied.")).toBeInTheDocument();
    const copied = writeText.mock.calls[0]?.[0] ?? "";
    expect(copied).not.toContain("/Users/");
    expect(copied).toContain("~/demucs-env/lib/x.py");
    expect(copied).toContain("cannot open ~: denied");
    expect(copied).toContain("E_SEP_FAILED");
    expect(copied).toContain('"presetId": "raw"');
  });

  it("copies the core's bundle, with its log, once it has it", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(() =>
      Promise.resolve(),
    );
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const usual = invoke.getMockImplementation();
    invoke.mockImplementation((command: string, args: AppliedPrep) =>
      command === "diagnostics_bundle"
        ? Promise.resolve("report\n--- engine.log ---\nboom")
        : usual?.(command, args),
    );
    await start();
    await emit("job://error", failed());
    expect(invoke).toHaveBeenCalledWith("diagnostics_bundle", {
      report: expect.stringContaining("E_SEP_FAILED") as string,
    });
    fireEvent.click(screen.getByRole("button", { name: "Copy diagnostics" }));
    expect(writeText).toHaveBeenLastCalledWith(
      "report\n--- engine.log ---\nboom",
    );
  });

  it("says so when the clipboard refuses", async () => {
    vi.stubGlobal("navigator", {
      clipboard: { writeText: () => Promise.reject(new Error("no")) },
    });
    await start();
    await emit("job://error", failed());
    fireEvent.click(screen.getByRole("button", { name: "Copy diagnostics" }));
    expect(await screen.findByText("Couldn't copy.")).toBeInTheDocument();
  });

  it("shows a progress bar that matches its value, with the time left", async () => {
    await start();
    const at = async (etaSec: number | null): Promise<void> => {
      await emit("job://progress", {
        jobId: "sep-1",
        phase: "separating",
        pct: 42,
        etaSec,
      });
    };
    await at(130);
    const bar = screen.getByRole("progressbar", { name: "Prep progress" });
    expect(bar).toHaveProperty("value", 42);
    expect(bar).toHaveProperty("max", 100);
    expect(bar).toHaveAttribute("aria-valuenow", "42");
    expect(bar).toHaveAttribute("aria-valuetext", "42% · about 2 min left");
    expect(screen.getByText("42% · about 2 min left")).toBeInTheDocument();
    await at(40);
    expect(screen.getByText("42% · about 40 sec left")).toBeInTheDocument();
    await at(null);
    expect(screen.getByText("42%")).toBeInTheDocument();
  });

  it("announces phases and completion, not every percent", async () => {
    await start();
    const progress = (phase: string, pct: number): Promise<void> =>
      emit("job://progress", { jobId: "sep-1", phase, pct, etaSec: 60 });
    // There before there is anything to say, so a screen reader is already listening.
    const live = screen.getByTestId("job-announcer");
    expect(live).toHaveAttribute("aria-live", "polite");
    await progress("separating", 10);
    expect(live).toHaveTextContent(/^Separating…$/);
    await progress("separating", 11);
    expect(live).toHaveTextContent(/^Separating…$/);
    await progress("prepping", 90);
    expect(live).toHaveTextContent(/^Preparing…$/);
    expect(screen.getByRole("progressbar").closest("[aria-live]")).toBeNull();
    await emit("job://done", { jobId: "sep-1", result: { cached: false } });
    expect(screen.getByTestId("job-announcer")).toBe(live);
    expect(live).toHaveTextContent(/^Stems ready\.$/);
  });

  it("hides stderr behind Details for unknown errors", async () => {
    await start();
    await emit("job://error", {
      jobId: "sep-1",
      code: "E_SEP_FAILED",
      message: "Separation failed.",
      retryable: true,
      details: "Traceback\nValueError: odd",
    });
    expect(screen.getByText("Details")).toBeInTheDocument();
    expect(screen.getByText(/ValueError: odd/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /lower memory/ })).toBeNull();
  });

  it("returns quietly to the panel after a cancel", async () => {
    await start();
    await emit("job://error", {
      jobId: "sep-1",
      code: "E_JOB_CANCELLED",
      message: "Separation cancelled.",
      retryable: true,
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      await screen.findByRole("button", { name: "Separate" }),
    ).toBeEnabled();
  });

  it("shows the message when starting fails", async () => {
    invoke.mockImplementation((command: string) => {
      if (command === "prep_run") return Promise.reject("Unknown project.");
      if (command === "prep_list_presets") return Promise.resolve([RAW]);
      if (command === "prep_plan") return Promise.resolve(plan);
      return Promise.resolve(null);
    });
    await start();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Unknown project.",
    );
    await emit("job://done", { jobId: "sep-9", result: { cached: false } });
    expect(screen.queryByText(/Stems ready/)).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("Unknown project.");
  });
  describe("after Drum Replacement Prep", () => {
    const DERIVED = `${PROJECT}/stems/htdemucs-ab/derived/no_drums.minus.wav`;
    const noDrums = row("no_drums", true);
    const ROWS: PrepTrack[] = [
      { ...noDrums, raw: { ...noDrums.raw, wav: DERIVED } },
      {
        ...row("drums", true),
        id: "drums.guide",
        role: "guide",
        label: "guide",
        muted: true,
      },
    ];

    async function prepDrumReplacement(): Promise<void> {
      plan = {
        ...REUSE_PLAN,
        derive: [{ name: "no_drums", method: "minus", cached: false }],
        outputs: [
          { stem: "no_drums", role: "main", cached: false },
          { stem: "drums", role: "guide", cached: false },
        ],
      };
      render(<Split projectDir={PROJECT} />, { wrapper: PrimaryScope });
      fireEvent.click(
        await screen.findByRole("radio", { name: "Replace the drums" }),
      );
      const run = screen.getByRole("button", { name: "Prepare" });
      await vi.waitFor(() => {
        expect(run).toBeEnabled();
      });
      fireEvent.click(run);
      await emit("job://done", {
        jobId: "sep-1",
        result: { cached: false, tracks: ROWS },
      });
    }

    function exportedOutputs(): unknown {
      fireEvent.click(screen.getByRole("button", { name: "Export" }));
      const call = invoke.mock.calls.find(([c]) => c === "export_stems");
      return (call?.[1] as { settings: { outputs: string[] } }).settings
        .outputs;
    }

    it("lists no_drums unmuted and the guide muted and labelled", async () => {
      await prepDrumReplacement();
      const lead = screen.getByRole("listitem", { name: "Music" });
      expect(within(lead).queryByText("Muted")).toBeNull();
      expect(
        within(lead).getByRole("button", { name: "Mute Music" }),
      ).toBeInTheDocument();
      const guide = screen.getByRole("listitem", { name: "Old drums" });
      expect(within(guide).getByText("Guide, silent")).toBeInTheDocument();
    });

    it("exports the plan's main outputs by default, named by the template", async () => {
      await prepDrumReplacement();
      fireEvent.click(screen.getByRole("button", { name: "Export stems" }));
      expect(
        screen.getByText("→ loop-1a2b3c_no_drums_drum-replace-prep.wav"),
      ).toBeInTheDocument();
      expect(exportedOutputs()).toEqual(["no_drums"]);
    });

    it("exports all of the plan's outputs once the guide is ticked", async () => {
      await prepDrumReplacement();
      fireEvent.click(screen.getByRole("button", { name: "Export stems" }));
      fireEvent.click(
        screen.getByRole("checkbox", { name: "Old drums (guide)" }),
      );
      expect(exportedOutputs()).toEqual(["no_drums", "drums.guide"]);
    });
  });

  describe("one primary action (SPEC §5.1)", () => {
    const primaries = (): (string | null)[] =>
      [...document.querySelectorAll("button.primary")].map(
        (button) => button.textContent,
      );
    const refusePlans = (): void => {
      const usual = invoke.getMockImplementation();
      invoke.mockImplementation((command: string, args: unknown) =>
        command === "prep_plan"
          ? Promise.reject("The engine is not answering.")
          : usual?.(command, args),
      );
    };

    it("is the fix when a run fails after its stems arrived", async () => {
      await start();
      await emit("job://stems", {
        jobId: "sep-1",
        stage: "prep",
        tracks: [row("drums", true)],
      });
      expect(primaries()).toEqual(["Separate"]);
      await emit("job://error", failed());
      expect(primaries()).toEqual(["Try again"]);
    });

    it("is the fix when the Prep panel fails beside prepped stems", async () => {
      refusePlans();
      lastTracks = [row("no_drums", true)];
      render(<Split projectDir={PROJECT} />, { wrapper: PrimaryScope });
      await screen.findByRole("alert");
      expect(
        screen.getByRole("button", { name: "Export stems" }),
      ).toBeInTheDocument();
      expect(primaries()).toEqual(["Try again"]);
    });

    it("is the failed run's fix when the Prep panel has failed too", async () => {
      await start();
      refusePlans();
      fireEvent.click(screen.getByRole("radio", { name: "High quality" }));
      await emit("job://error", failed({ code: "E_SEP_OOM" }));
      await vi.waitFor(() => {
        expect(screen.getAllByRole("alert")).toHaveLength(2);
      });
      expect(primaries()).toEqual(["Retry with lower memory use"]);
    });

    it("is the fix while a finished export is still unseen", async () => {
      lastTracks = [row("no_drums", true)];
      render(<Split projectDir={PROJECT} />, { wrapper: PrimaryScope });
      fireEvent.click(
        await screen.findByRole("button", { name: "Export stems" }),
      );
      fireEvent.click(screen.getByRole("button", { name: "Export" }));
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      await emit("job://done", {
        jobId: "exp-1",
        result: { files: ["/a.wav"], manifest: "/m.json", dir: "/x" },
      });
      const run = await screen.findByRole("button", {
        name: /^(Separate|Prepare)$/,
      });
      await vi.waitFor(() => {
        expect(run).toBeEnabled();
      });
      fireEvent.click(run);
      // No stems yet: the export is only a way back to its result.
      expect(primaries()).toEqual(["Separate"]);
      await emit("job://error", failed());
      expect(primaries()).toEqual(["Try again"]);
    });
  });
});

describe("helpers", () => {
  it("takes the project id from the folder name", () => {
    expect(projectIdOf("/a/b/loop-1a2b3c")).toBe("loop-1a2b3c");
    expect(projectIdOf("/a/b/loop-1a2b3c/")).toBe("loop-1a2b3c");
  });

  it("steps the retry from segment 7 to the CPU and then stops", () => {
    expect(nextLowerMemory(undefined)).toEqual({ segment: 7 });
    expect(nextLowerMemory({ segment: 7 })).toEqual({
      segment: 7,
      device: "cpu",
    });
    expect(nextLowerMemory({ segment: 7, device: "cpu" })).toBeNull();
  });
});
