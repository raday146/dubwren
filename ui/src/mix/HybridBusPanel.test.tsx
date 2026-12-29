/** "Fit the drums", the Hybrid Bus on the Mix screen (SPEC §4.8.13, §5.3), over a fake core and Web Audio. */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  AutoMatchRecord,
  HybridBus,
  ProjectDocument,
  Track,
} from "../../../contracts/src/project";
import { FakeContext } from "../prep/fakeAudio";
import { file, row, wav } from "../prep/playbackHelpers";
import { PrimaryScope } from "../primary";
import { resetPanel } from "./HybridBusPanel";
import Mix from "./Mix";

const invoke = vi.hoisted(() => vi.fn());
const dialog = vi.hoisted(() => vi.fn());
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
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: dialog }));
// With or without `just build-wasm`, the bus has its kernels here.
vi.mock("virtual:dsp-kernels", () => ({ default: new Uint8Array(8) }));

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

const BUS: HybridBus = {
  enabled: true,
  members: ["no_drums", "loop"],
  keyTrackId: "loop",
  duckTargetIds: ["no_drums"],
  inserts: {
    loop: {
      bandwidth: { enabled: true, freqHz: null, slope: 24 },
      tone: { enabled: true, lowGainDb: 0, highGainDb: 0 },
      autoGainDb: 0,
      balanceDb: 0,
      sat: { enabled: true, driveDb: 1.5, mixPct: 20 },
    },
  },
  duck: {
    enabled: true,
    depthDb: 1.5,
    crossoverHz: 150,
    releaseMs: 120,
    lookaheadMs: 5,
  },
  room: {
    enabled: false,
    irId: "small-room-a",
    sends: { loop: -18, no_drums: -18 },
    returnDb: 0,
  },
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
};

const INSERT = "/hybridBus/inserts/loop";
const PATCH: AutoMatchRecord["values"] = {
  "/tracks/loop/offsetSec": 0.31,
  "/tracks/loop/drumLoop/nudgeMs": 0,
  [`${INSERT}/autoGainDb`]: 3.2,
  [`${INSERT}/bandwidth/freqHz`]: 16_200,
  "/hybridBus/glue/enabled": true,
  "/hybridBus/glue/thresholdDb": -21.4,
};
const RECORD: AutoMatchRecord = {
  version: 1,
  ranAt: "2026-12-24T10:00:00.000Z",
  inputsHash: "h1",
  values: PATCH,
  alignment: { offsetSec: 0.31, alternatives: [0.31, 0.42] },
  swing: { grid: "16th", guidePct: 58, loopPct: 50 },
  warnings: ["swing-mismatch", "glue-target-missed"],
};

let disk: ProjectDocument;
let revision: number;
let hash: () => Promise<string>;
const withBus = (bus: Partial<HybridBus> = {}): void => {
  disk = { ...disk, hybridBus: { ...BUS, ...bus } };
};

/** The core's own write: the loop at `offsetSec`, with `nudgeMs`. */
function moveOnDisk(offsetSec: number, nudgeMs: number): void {
  disk = structuredClone(disk);
  disk.tracks = disk.tracks.map((t) =>
    t.drumLoop ? { ...t, offsetSec, drumLoop: { ...t.drumLoop, nudgeMs } } : t,
  );
  disk.updatedAt = `core${String(++revision)}`;
}
let nudged: (ms: number) => void;

beforeEach(() => {
  resetPanel();
  nudged = () => undefined;
  handlers.clear();
  dialog.mockReset();
  revision = 0;
  hash = () => Promise.resolve("h1");
  disk = {
    schemaVersion: 7,
    id: "p",
    bpm: { value: 92, source: "user", firstBeatSec: 0 },
    source: { durationSec: 10, sha256: "s" },
    prep: null,
    hybridBus: null,
    tracks: [
      track("no_drums"),
      track("drums.guide", { mute: true }),
      track("loop", {
        kind: "aux",
        name: "break",
        file: "layers/loop.wav",
        offsetSec: 0.2,
        loop: { enabled: true },
        drumLoop: {
          guideTrackId: "drums.guide",
          align: {
            lagSec: 0.2,
            confidence: 0.9,
            method: "auto",
            alternatives: [0.2, 0.31],
          },
          nudgeMs: 0,
          seam: { mode: "fade", samples: 220 },
        },
      }),
    ],
    updatedAt: "r0",
  } as unknown as ProjectDocument;
  vi.stubGlobal("AudioContext", FakeContext);
  vi.stubGlobal("fetch", () =>
    Promise.resolve({
      ok: true,
      status: 206,
      arrayBuffer: () => Promise.resolve(wav()),
    }),
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  invoke.mockReset();
  invoke.mockImplementation(
    (command: string, args: { doc: ProjectDocument; ms: number }) => {
      switch (command) {
        case "project_open":
          return Promise.resolve(disk);
        case "project_save":
          disk = { ...args.doc, updatedAt: `r${String(++revision)}` };
          return Promise.resolve({ saved: true, updatedAt: disk.updatedAt });
        case "prep_tracks":
          return Promise.resolve([
            row("no_drums"),
            { ...row("drums.guide"), name: "drums", role: "guide" },
          ]);
        case "layer_file":
          return Promise.resolve(file("loop"));
        case "layer_build_loop":
          return Promise.resolve({
            loopFile: "/p/l.wav",
            periodSamples: 88_200,
          });
        case "layer_import":
          return Promise.resolve({
            id: "rain",
            name: "rain",
            file: "layers/rain.wav",
            trackFile: file("rain"),
          });
        case "hybrid_build_control":
          return Promise.resolve({
            controlFile: "/p/c.wav",
            periodSamples: 88_200,
          });
        case "hybrid_inputs_hash":
          return hash();
        case "drum_loop_set_nudge":
          nudged(args.ms);
          return Promise.resolve();
        case "drum_loop_align":
          return Promise.resolve({ jobId: "a1" });
        case "hybrid_auto_match":
          return Promise.resolve({ jobId: "j1" });
        case "hybrid_bus_create":
          withBus();
          disk = { ...disk, updatedAt: "core" };
          return Promise.resolve();
        default:
          return Promise.resolve();
      }
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const settle = (ms = 20): Promise<void> =>
  act(() => new Promise<void>((done) => setTimeout(done, ms)));
const emit = async (name: string, payload: object): Promise<void> => {
  act(() => {
    handlers.get(name)?.forEach((h) => {
      h({ payload });
    });
  });
  await settle();
};
const calls = (command: string): unknown[] =>
  invoke.mock.calls.filter(([c]) => c === command).map(([, args]) => args);
const undo = async (shiftKey = false): Promise<void> => {
  fireEvent.keyDown(window, {
    key: "z",
    code: "KeyZ",
    metaKey: true,
    shiftKey,
  });
  await settle();
};

/** The screen with the panel, all of its settings open unless they are to stay as they were. */
async function mounted(showAll = true): Promise<HTMLElement> {
  render(
    <PrimaryScope>
      <Mix projectId="p" coreWrites={0} />
    </PrimaryScope>,
  );
  const panel = await screen.findByRole("region", { name: "Fit the drums" });
  await settle();
  const all = within(panel).queryByRole("button", {
    name: "Show all settings",
  });
  if (showAll && all) fireEvent.click(all);
  return panel;
}
const click = async (panel: HTMLElement, name: string): Promise<void> => {
  fireEvent.click(within(panel).getByRole("button", { name }));
  await settle();
};
/** The loop's own controls, behind the row's "Adjust". */
const slot = (): HTMLElement => {
  const adjust = screen.getByRole("button", { name: "Adjust New drums" });
  if (adjust.getAttribute("aria-expanded") === "false") fireEvent.click(adjust);
  return screen.getByRole("region", { name: "New drums controls" });
};
const slider = (panel: HTMLElement, name: string): HTMLElement =>
  within(panel).getByRole("slider", { name });
const group = (panel: HTMLElement, name: string): HTMLElement =>
  within(panel).getByRole("group", { name });
const marks = (el: HTMLElement): number =>
  within(el).queryAllByRole("img", { name: "Set by Match to song" }).length;
/** The bus as the document has it, once it is saved. */
async function savedBus(): Promise<HybridBus> {
  await settle(600);
  if (!disk.hybridBus) throw new Error("no bus");
  return disk.hybridBus;
}
async function accessible(el: HTMLElement): Promise<void> {
  const result = await axe.run(el, {
    rules: { "color-contrast": { enabled: false } },
  });
  expect(
    result.violations.map((v) => `${v.id}: ${v.nodes[0]?.html ?? ""}`),
  ).toEqual([]);
}
const finishMatch = (): Promise<void> =>
  emit("job://done", { jobId: "j1", result: { patch: PATCH, record: RECORD } });

describe("a loop from before the bus", () => {
  it("offers to set the bus up, one undo step", async () => {
    const panel = await mounted();
    await accessible(panel);
    await click(panel, "Set up the Hybrid Bus");
    expect(calls("hybrid_bus_create")).toEqual([{ projectId: "p" }]);
    await click(panel, "Show all settings");
    expect(slider(panel, "Balance")).toBeInTheDocument();
    await undo();
    expect(
      within(panel).getByRole("button", { name: "Set up the Hybrid Bus" }),
    ).toBeEnabled();
  });

  it("says why it could not", async () => {
    const panel = await mounted();
    invoke.mockRejectedValueOnce("There is no drum loop.");
    await click(panel, "Set up the Hybrid Bus");
    expect(within(panel).getByRole("alert")).toHaveTextContent(
      "There is no drum loop.",
    );
  });
});

it("is not there in a project with neither a loop nor a bus", async () => {
  disk = { ...disk, tracks: disk.tracks.slice(0, 2) };
  render(<Mix projectId="p" coreWrites={0} />);
  await screen.findByText(/Your drum loop goes here/);
  expect(screen.queryByRole("region", { name: "Fit the drums" })).toBeNull();
});

describe("Auto-Match", () => {
  it("saves first, shows progress, and applies the result as one undo step", async () => {
    withBus();
    const panel = await mounted();
    fireEvent.keyDown(slider(panel, "Balance"), { key: "ArrowUp" });
    await click(panel, "Match to song");
    const order = invoke.mock.calls.map(([c]) => String(c));
    expect(order.indexOf("project_save")).toBeGreaterThan(-1);
    expect(order.indexOf("project_save")).toBeLessThan(
      order.indexOf("hybrid_auto_match"),
    );
    expect(calls("hybrid_auto_match")).toEqual([
      { projectId: "p", mode: "fill" },
    ]);
    await emit("job://progress", { jobId: "j1", phase: "analyzing", pct: 40 });
    expect(
      within(panel).getByRole("progressbar", { name: "Match progress" }),
    ).toHaveValue(40);
    expect(
      within(panel).getByRole("button", { name: "Match to song" }),
    ).toBeDisabled();
    await accessible(panel);

    await finishMatch();
    expect(group(panel, "Timing")).toHaveTextContent("+310.0 ms");
    expect(marks(group(panel, "Loudness"))).toBe(1);
    expect(group(panel, "Glue")).toHaveTextContent("−21.4 dB");
    expect(group(panel, "Swing")).toHaveTextContent(
      "guide 58% (16th) · loop 50%",
    );
    expect(group(panel, "Swing")).toHaveTextContent(
      "The loop swings less than the guide.",
    );
    // It is information, not a problem: plain text, unlike the glue's warning.
    const swing = within(panel).getByText(
      "The loop swings less than the guide.",
    );
    expect(swing).not.toHaveClass("warning");
    expect(within(group(panel, "Swing")).queryByRole("status")).toBeNull();
    expect(panel).toHaveTextContent("the closest threshold was used");
    await accessible(panel);

    await undo();
    expect(group(panel, "Timing")).toHaveTextContent("+200.0 ms");
    expect(marks(panel)).toBe(0);
    // The edit from before the run is still there, one more step back.
    expect(slider(panel, "Balance")).toHaveAttribute("aria-valuenow", "0.5");
    await undo(true);
    expect(group(panel, "Timing")).toHaveTextContent("+310.0 ms");
  });

  describe("the alignment warning", () => {
    const UNSURE = "The loop could not be aligned reliably";
    /** The core's write: the loop at `lagSec` after a run that was not sure. */
    const alignOnDisk = (
      lagSec: number,
      method: "auto" | "manual",
      touched: string[] = [],
    ): void => {
      moveOnDisk(lagSec, 0);
      const loop = disk.tracks.find((t) => t.drumLoop)?.drumLoop;
      if (!loop || !disk.hybridBus) throw new Error("no loop or bus");
      loop.align = {
        lagSec,
        confidence: 0.2,
        method,
        alternatives: [0.31, 0.42],
      };
      disk.hybridBus.touched = touched;
    };
    const uncertainMatch = async (panel: HTMLElement): Promise<void> => {
      await click(panel, "Match to song");
      await emit("job://done", {
        jobId: "j1",
        result: {
          patch: {},
          record: { ...RECORD, values: {}, warnings: ["alignment-uncertain"] },
        },
      });
    };
    const alignJob = async (applied: boolean): Promise<void> => {
      await emit("job://done", { jobId: "a1", result: { applied } });
    };
    const waiting = async (): Promise<HTMLElement> => {
      withBus();
      alignOnDisk(0, "auto");
      const panel = await mounted();
      await uncertainMatch(panel);
      expect(panel).toHaveTextContent(UNSURE);
      return panel;
    };

    it("goes once a lag is picked, also through another match, and comes back with undo", async () => {
      const panel = await waiting();
      await savedBus();
      await click(panel, "Use lag +310 ms");
      alignOnDisk(0.31, "auto", ["/tracks/loop/offsetSec"]);
      await alignJob(true);
      expect(panel).not.toHaveTextContent(UNSURE);
      expect(screen.getByText("Picked")).toBeInTheDocument();
      await uncertainMatch(panel);
      expect(panel).not.toHaveTextContent(UNSURE);
      await undo();
      await undo();
      expect(panel).toHaveTextContent(UNSURE);
    });

    it("goes once the loop is nudged", async () => {
      const panel = await waiting();
      await savedBus();
      nudged = () => {
        alignOnDisk(0.001, "manual", ["/tracks/loop/drumLoop/nudgeMs"]);
      };
      await click(panel, "Nudge 1 ms later");
      expect(panel).not.toHaveTextContent(UNSURE);
      await uncertainMatch(panel);
      expect(panel).not.toHaveTextContent(UNSURE);
    });

    it("goes once an Offset is typed, and an uncertain Auto-align brings it back until the next move", async () => {
      const panel = await waiting();
      const type = async (value: string): Promise<void> => {
        slot();
        const offset = screen.getByRole("textbox", {
          name: "New drums offset (s)",
        });
        fireEvent.change(offset, { target: { value } });
        fireEvent.blur(offset);
        await settle();
      };
      await type("0.5");
      expect(panel).not.toHaveTextContent(UNSURE);
      await savedBus();
      fireEvent.click(screen.getByRole("button", { name: "Auto-align" }));
      await settle();
      alignOnDisk(0.5, "manual", ["/tracks/loop/offsetSec"]);
      await alignJob(false);
      expect(panel).toHaveTextContent(UNSURE);
      await type("0.6");
      expect(panel).not.toHaveTextContent(UNSURE);
    });

    it("still shows after the screen is left and opened again", async () => {
      withBus();
      alignOnDisk(0, "auto");
      await mounted();
      cleanup();
      expect(await mounted()).toHaveTextContent(UNSURE);
    });
  });

  it("clears ✦ on a user's edit, which lands in `touched`", async () => {
    withBus();
    const panel = await mounted();
    await click(panel, "Match to song");
    await finishMatch();
    fireEvent.keyDown(slider(panel, "Loudness gain"), { key: "ArrowUp" });
    await settle();
    expect(marks(group(panel, "Loudness"))).toBe(0);
    await click(panel, "Glue");
    const bus = await savedBus();
    expect(bus.touched).toEqual([
      `${INSERT}/autoGainDb`,
      "/hybridBus/glue/enabled",
    ]);
    expect(bus.inserts.loop?.autoGainDb).toBe(3.7);
    expect(bus.glue.enabled).toBe(false);
  });

  it("says that a frequency it set is the source's cliff, until the user sets another", async () => {
    withBus();
    const panel = await mounted();
    const cliff = "(detected cliff in source)";
    await click(panel, "Match to song");
    await finishMatch();
    expect(group(panel, "Bandwidth")).toHaveTextContent(cliff);
    fireEvent.keyDown(slider(panel, "Low-pass frequency"), {
      key: "ArrowDown",
    });
    await settle();
    expect(group(panel, "Bandwidth")).not.toHaveTextContent(cliff);
  });

  it("ends the Timing row's ✦ when the slot moves the loop, and an alignment is not the user's edit", async () => {
    withBus();
    const panel = await mounted();
    await click(panel, "Match to song");
    await finishMatch();
    expect(marks(group(panel, "Timing"))).toBe(1);
    await savedBus();
    // What `drum_loop_align` leaves behind, and how its end is told.
    await click(slot(), "Auto-align");
    moveOnDisk(0.42, 0);
    await emit("job://done", { jobId: "a1", result: {} });
    expect(group(panel, "Timing")).toHaveTextContent("+420.0 ms");
    expect(marks(group(panel, "Timing"))).toBe(0);
    expect((await savedBus()).touched).toEqual([]);
  });

  it("ends the Timing row's ✦ on a nudge, also one that is taken back", async () => {
    withBus({
      autoMatch: {
        ...RECORD,
        values: {
          "/tracks/loop/offsetSec": 0.2,
          "/tracks/loop/drumLoop/nudgeMs": 0,
        },
      },
    });
    const panel = await mounted();
    expect(marks(group(panel, "Timing"))).toBe(1);
    nudged = (ms) => {
      moveOnDisk(0.2 + ms / 1000, ms);
      disk.hybridBus?.touched.push("/tracks/loop/drumLoop/nudgeMs");
    };
    await click(panel, "Nudge 1 ms later");
    expect(marks(group(panel, "Timing"))).toBe(0);
    await click(panel, "Nudge 1 ms earlier");
    expect(group(panel, "Timing")).toHaveTextContent("+200.0 ms");
    expect(marks(group(panel, "Timing"))).toBe(0);
  });

  it("Reset & Match runs in `reset`", async () => {
    withBus();
    const panel = await mounted();
    await click(panel, "Reset & Match");
    expect(calls("hybrid_auto_match")).toEqual([
      { projectId: "p", mode: "reset" },
    ]);
  });

  it("shows a failed run's message, and tries again", async () => {
    withBus();
    const panel = await mounted();
    await click(panel, "Match to song");
    await emit("job://error", {
      jobId: "j1",
      code: "E_MATCH_FAILED",
      message: "Set the project's tempo before matching a loop.",
    });
    expect(within(panel).getByRole("alert")).toHaveTextContent(
      "Set the project's tempo",
    );
    await click(panel, "Try again");
    expect(calls("hybrid_auto_match")).toHaveLength(2);
    expect(within(panel).queryByRole("alert")).toBeNull();
  });

  it("does not run on a project that could not be saved", async () => {
    withBus();
    const panel = await mounted();
    fireEvent.keyDown(slider(panel, "Balance"), { key: "ArrowUp" });
    invoke.mockRejectedValueOnce("The disk is full.");
    await click(panel, "Match to song");
    expect(calls("hybrid_auto_match")).toEqual([]);
    expect(within(panel).getByRole("alert")).toHaveTextContent(
      "The disk is full.",
    );
  });

  it("is the screen's one primary button", async () => {
    withBus();
    await mounted();
    const primary = screen
      .getAllByRole("button")
      .filter((b) => b.classList.contains("primary"));
    expect(primary.map((b) => b.textContent)).toEqual(["Match to song"]);
  });
});

describe("a match and the slot's commands", () => {
  const WAITS = "The loop can be changed when Match to song is done.";
  const HOLDS = "Match to song can run when the drum loop command is done.";

  it("holds every command that writes the loop while a match runs, and says why", async () => {
    withBus();
    const panel = await mounted();
    await click(panel, "Match to song");
    for (const name of [
      "Load loop…",
      "Auto-align",
      "Remove loop",
      "Nudge 1 ms later",
    ]) {
      const button = within(slot()).getByRole("button", { name });
      expect(button).toBeDisabled();
      expect(button).toHaveAccessibleDescription(WAITS);
    }
    expect(within(slot()).getByText(WAITS)).toBeVisible();
    for (const name of ["Use lag +310 ms", "Nudge 1 ms later"]) {
      const button = within(panel).getByRole("button", { name });
      expect(button).toBeDisabled();
      expect(button).toHaveAccessibleDescription(WAITS);
    }
    // The spin button keeps the focus it may have, but does not step.
    const nudge = within(slot()).getByRole("spinbutton");
    expect(nudge).toHaveAttribute("aria-disabled", "true");
    expect(nudge).toHaveAccessibleDescription(WAITS);
    fireEvent.keyDown(nudge, { key: "ArrowRight" });
    await settle();
    expect(calls("drum_loop_set_nudge")).toEqual([]);
    // Listening writes nothing.
    expect(within(slot()).getByRole("radio", { name: "Guide" })).toBeEnabled();
    await accessible(slot());

    await finishMatch();
    expect(
      within(slot()).getByRole("button", { name: "Auto-align" }),
    ).toBeEnabled();
    expect(screen.queryByText(WAITS)).toBeNull();
    await undo();
    expect(group(panel, "Timing")).toHaveTextContent("+200.0 ms");
  });

  it("does not try a failed alignment again while a match runs", async () => {
    withBus();
    const panel = await mounted();
    await click(slot(), "Auto-align");
    await emit("job://error", {
      jobId: "a1",
      code: "E_ALIGN_FAILED",
      message: "No onsets.",
    });
    await click(panel, "Match to song");
    expect(
      within(slot()).getByRole("button", { name: "Try again" }),
    ).toBeDisabled();
  });

  it("holds Auto-Match while the slot runs a job, a nudge or its file dialog", async () => {
    withBus();
    const panel = await mounted();
    const held = (): boolean[] =>
      ["Match to song", "Reset & Match"].map((name) => {
        const button = within(panel).getByRole<HTMLButtonElement>("button", {
          name,
        });
        if (button.disabled) {
          expect(button).toHaveAccessibleDescription(HOLDS);
        }
        return button.disabled;
      });
    expect(held()).toEqual([false, false]);
    await click(slot(), "Auto-align");
    expect(held()).toEqual([true, true]);
    await emit("job://done", { jobId: "a1", result: {} });
    expect(held()).toEqual([false, false]);

    fireEvent.click(
      within(panel).getByRole("button", { name: "Nudge 1 ms later" }),
    );
    expect(held()).toEqual([true, true]);
    await settle();
    expect(held()).toEqual([false, false]);

    let choose: (path: string | null) => void = () => undefined;
    dialog.mockReturnValue(
      new Promise((resolve) => {
        choose = resolve;
      }),
    );
    await click(slot(), "Load loop…");
    expect(held()).toEqual([true, true]);
    choose(null);
    await settle();
    expect(held()).toEqual([false, false]);
  });
});

describe("the inputs", () => {
  const outdated = (): HTMLElement | null =>
    screen.queryByText(/Inputs changed since last match/);

  it("are asked about once, and again only for a change the hash covers", async () => {
    withBus({ autoMatch: RECORD });
    const panel = await mounted();
    await settle(400);
    expect(calls("hybrid_inputs_hash")).toHaveLength(1);
    expect(outdated()).toBeNull();
    fireEvent.keyDown(slider(panel, "Balance"), { key: "ArrowUp" });
    await settle(400);
    expect(calls("hybrid_inputs_hash")).toHaveLength(1);
    hash = () => Promise.resolve("h2");
    fireEvent.keyDown(
      screen.getByRole("slider", { name: "New drums offset" }),
      {
        key: "ArrowRight",
      },
    );
    await settle(400);
    expect(calls("hybrid_inputs_hash")).toHaveLength(2);
    expect(outdated()).toBeInTheDocument();
    await click(panel, "Re-run");
    expect(calls("hybrid_auto_match")).toEqual([
      { projectId: "p", mode: "fill" },
    ]);
  });

  it("ignores the answer for a document that has moved on", async () => {
    withBus({ autoMatch: RECORD });
    const answers: ((h: string) => void)[] = [];
    hash = () => new Promise((resolve) => answers.push(resolve));
    await mounted();
    await settle(400);
    fireEvent.keyDown(
      screen.getByRole("slider", { name: "New drums offset" }),
      {
        key: "ArrowRight",
      },
    );
    await settle(400);
    expect(answers).toHaveLength(2);
    answers[1]?.("h1");
    answers[0]?.("stale");
    await settle();
    expect(outdated()).toBeNull();
  });
});

describe("the rows", () => {
  it("toggle each module, the whole bus and a member's route", async () => {
    withBus();
    const panel = await mounted();
    for (const name of ["Tone", "Bandwidth", "Sat", "Duck", "Room", "Glue"]) {
      await click(panel, name);
    }
    fireEvent.click(within(panel).getByRole("radio", { name: "Before" }));
    fireEvent.click(within(panel).getByRole("checkbox", { name: "New drums" }));
    const bus = await savedBus();
    const insert = bus.inserts.loop;
    expect([
      insert?.tone?.enabled,
      insert?.bandwidth?.enabled,
      insert?.sat?.enabled,
      bus.duck.enabled,
      bus.room.enabled,
      bus.glue.enabled,
      bus.enabled,
    ]).toEqual([false, false, false, false, true, true, false]);
    expect(bus.members).toEqual(["no_drums"]);
    expect(bus.touched).toEqual([
      `${INSERT}/tone/enabled`,
      `${INSERT}/bandwidth/enabled`,
      `${INSERT}/sat/enabled`,
      "/hybridBus/duck/enabled",
      "/hybridBus/room/enabled",
      "/hybridBus/glue/enabled",
      "/hybridBus/enabled",
      "/hybridBus/members",
    ]);
  });

  it("take a typed value, held to the module's range", async () => {
    withBus();
    const panel = await mounted();
    fireEvent.click(
      within(panel).getByRole("button", { name: /^Type Duck depth, / }),
    );
    const field = within(panel).getByRole("textbox", { name: "Duck depth" });
    fireEvent.change(field, { target: { value: "9 dB" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect((await savedBus()).duck.depthDb).toBe(4);
  });

  it("go back to the bus's defaults on a double click", async () => {
    // Every value off its default; what comes back is what the core creates a bus with.
    withBus({
      inserts: {
        loop: {
          bandwidth: { enabled: true, freqHz: 9000, slope: 24 },
          tone: { enabled: true, lowGainDb: 1, highGainDb: 1 },
          autoGainDb: 1,
          balanceDb: 1,
          sat: { enabled: true, driveDb: 1, mixPct: 1 },
        },
      },
      duck: {
        enabled: true,
        depthDb: 1,
        crossoverHz: 100,
        releaseMs: 100,
        lookaheadMs: 1,
      },
      room: { ...BUS.room, sends: { loop: -1, no_drums: -1 }, returnDb: 1 },
      glue: {
        enabled: false,
        thresholdDb: -1,
        ratio: 3,
        kneeDb: 1,
        attackMs: 10,
        releaseMs: 100,
        makeupDb: 1,
        mixPct: 1,
      },
    });
    const panel = await mounted();
    for (const { ariaLabel } of within(panel).getAllByRole("slider")) {
      fireEvent.doubleClick(slider(panel, ariaLabel ?? ""));
    }
    const { inserts, duck, room, glue } = await savedBus();
    expect({ inserts, duck, room, glue }).toEqual({
      inserts: BUS.inserts,
      duck: BUS.duck,
      room: BUS.room,
      glue: BUS.glue,
    });
  });

  it("set a low-pass where Auto-Match found no cliff, and take it off again", async () => {
    withBus();
    const panel = await mounted();
    expect(group(panel, "Bandwidth")).toHaveTextContent("no low-pass");
    await click(panel, "Set a low-pass");
    expect(slider(panel, "Low-pass frequency")).toHaveAttribute(
      "aria-valuetext",
      "16.0 kHz",
    );
    await click(panel, "Remove the low-pass");
    expect((await savedBus()).inserts.loop?.bandwidth?.freqHz).toBeNull();
  });

  it("nudge and re-place the loop through the core's own commands", async () => {
    withBus();
    const panel = await mounted();
    await click(panel, "Nudge 1 ms later");
    expect(calls("drum_loop_set_nudge")).toEqual([{ projectId: "p", ms: 1 }]);
    await click(panel, "Use lag +310 ms");
    expect(calls("drum_loop_align")).toEqual([
      { projectId: "p", lagSec: 0.31 },
    ]);
  });

  it("still show the bus when its loop has been removed", async () => {
    withBus({ keyTrackId: null, members: ["no_drums"], inserts: {} });
    disk = { ...disk, tracks: disk.tracks.slice(0, 2) };
    const panel = await mounted();
    expect(panel).toHaveTextContent(
      "Load a drum loop to match it to the guide.",
    );
    expect(
      within(panel).getByRole("button", { name: "Match to song" }),
    ).toBeDisabled();
    await accessible(panel);
  });
});

describe("the rest of Mix", () => {
  it("lists a move of the key track as the user's, and of no other", async () => {
    withBus();
    await mounted();
    slot();
    fireEvent.keyDown(
      screen.getByRole("slider", { name: "New drums offset" }),
      {
        key: "ArrowRight",
      },
    );
    const offset = screen.getByRole("textbox", {
      name: "New drums offset (s)",
    });
    fireEvent.change(offset, { target: { value: "0.5" } });
    fireEvent.keyDown(offset, { key: "Enter" });
    expect((await savedBus()).touched).toEqual(["/tracks/loop/offsetSec"]);
    fireEvent.keyDown(screen.getByRole("slider", { name: "New drums fader" }), {
      key: "ArrowDown",
    });
    expect((await savedBus()).touched).toEqual(["/tracks/loop/offsetSec"]);
  });

  it("nudges a dragged loop from where it is, and one undo takes back each step", async () => {
    withBus();
    const panel = await mounted();
    const placed = () => {
      const { offsetSec, drumLoop } = disk.tracks[2] as Track;
      return [offsetSec, drumLoop?.align?.lagSec, drumLoop?.nudgeMs];
    };
    // The core's rule: the stored base plus the nudge.
    nudged = (ms) => {
      moveOnDisk((placed()[1] ?? 0) + ms / 1000, ms);
    };
    await click(panel, "Nudge 1 ms later");
    expect(placed()).toEqual([0.201, 0.2, 1]);
    slot();
    const offset = screen.getByRole("textbox", {
      name: "New drums offset (s)",
    });
    fireEvent.change(offset, { target: { value: "0.5" } });
    fireEvent.keyDown(offset, { key: "Enter" });
    await savedBus();
    expect(placed()).toEqual([0.5, 0.5, 0]);
    await click(panel, "Nudge 1 ms later");
    expect(placed()).toEqual([0.501, 0.5, 1]);
    await undo();
    await savedBus();
    expect(placed()).toEqual([0.5, 0.5, 0]);
    await undo();
    await savedBus();
    expect(placed()).toEqual([0.201, 0.2, 1]);
    expect(disk.tracks[2]?.drumLoop?.align?.method).toBe("auto");
    await undo(true);
    await savedBus();
    expect(placed()).toEqual([0.5, 0.5, 0]);
  });

  it("puts a new layer on the bus, and undo takes both away", async () => {
    withBus();
    await mounted();
    dialog.mockResolvedValue("/tmp/rain.wav");
    fireEvent.click(screen.getByRole("button", { name: /Add a sound/ }));
    expect((await savedBus()).members).toEqual(["no_drums", "loop", "rain"]);
    await undo();
    expect((await savedBus()).members).toEqual(["no_drums", "loop"]);
    expect(disk.tracks.map((t) => t.id)).not.toContain("rain");
  });
});

describe("the four controls", () => {
  const FIELDS = ["Level", "Tone", "Make room", "Glue"];

  it("edit exactly the field of their row, one undo step each", async () => {
    withBus();
    const panel = await mounted();
    for (const name of FIELDS) {
      fireEvent.keyDown(slider(panel, name), { key: "ArrowDown" });
    }
    const bus = await savedBus();
    expect(bus.touched).toEqual([
      `${INSERT}/autoGainDb`,
      `${INSERT}/tone/highGainDb`,
      "/hybridBus/duck/depthDb",
      "/hybridBus/glue/mixPct",
    ]);
    const { inserts, duck, glue } = structuredClone(BUS);
    const insert = inserts.loop;
    if (!insert?.tone) throw new Error("no insert");
    insert.autoGainDb = bus.inserts.loop?.autoGainDb ?? 0;
    insert.tone.highGainDb = bus.inserts.loop?.tone?.highGainDb ?? 0;
    duck.depthDb = bus.duck.depthDb;
    glue.mixPct = bus.glue.mixPct;
    expect({ ...bus, touched: [] }).toEqual({ ...BUS, inserts, duck, glue });
    for (const [mine, row] of [
      ["Level", "Loudness gain"],
      ["Make room", "Duck depth"],
    ] as const) {
      expect(slider(panel, mine).getAttribute("aria-valuenow")).toBe(
        slider(panel, row).getAttribute("aria-valuenow"),
      );
    }
    await undo();
    expect((await savedBus()).glue.mixPct).toBe(BUS.glue.mixPct);
    expect((await savedBus()).duck.depthDb).toBe(duck.depthDb);
  });

  it("say Darker or Brighter with the dB, and read both back", async () => {
    withBus();
    const panel = await mounted(false);
    const tone = slider(panel, "Tone");
    const type = (value: string): void => {
      fireEvent.click(
        within(panel).getByRole("button", { name: /^Type Tone, / }),
      );
      const field = within(panel).getByRole("textbox", { name: "Tone" });
      fireEvent.change(field, { target: { value } });
      fireEvent.keyDown(field, { key: "Enter" });
    };
    type("-2");
    expect(tone).toHaveAttribute("aria-valuetext", "Darker −2.0 dB");
    type("Brighter 1.5 dB");
    expect(tone).toHaveAttribute("aria-valuetext", "Brighter +1.5 dB");
  });

  it("are shown off with their module, and moving one does not switch it on", async () => {
    withBus({ glue: { ...BUS.glue, enabled: false } });
    const panel = await mounted(false);
    const glue = slider(panel, "Glue");
    expect(glue).toHaveAccessibleDescription(/^Off/);
    expect(slider(panel, "Make room")).not.toHaveAccessibleDescription(/^Off/);
    fireEvent.keyDown(glue, { key: "ArrowDown" });
    const bus = await savedBus();
    expect(bus.glue.mixPct).toBeLessThan(100);
    expect(bus.glue.enabled).toBe(false);
  });

  it("wait for a loop, but not Glue, the Room or Before / After", async () => {
    withBus({ keyTrackId: null, members: ["no_drums"], inserts: {} });
    disk = { ...disk, tracks: disk.tracks.slice(0, 2) };
    const panel = await mounted();
    const why = "Load a drum loop to match it to the guide.";
    for (const name of ["Level", "Tone", "Make room", "Duck depth"]) {
      const held = slider(panel, name);
      expect(held).toHaveAttribute("aria-disabled", "true");
      expect(held).toHaveAccessibleDescription(why);
      fireEvent.keyDown(held, { key: "ArrowDown" });
      fireEvent.doubleClick(held);
    }
    for (const name of ["Match to song", "Reset & Match", "Duck"]) {
      const held = within(panel).getByRole("button", { name });
      expect(held).toBeDisabled();
      expect(held).toHaveAccessibleDescription(why);
    }
    fireEvent.keyDown(slider(panel, "Glue"), { key: "ArrowDown" });
    fireEvent.click(within(panel).getByRole("radio", { name: "Before" }));
    await click(panel, "Room");
    expect((await savedBus()).touched).toEqual([
      "/hybridBus/glue/mixPct",
      "/hybridBus/enabled",
      "/hybridBus/room/enabled",
    ]);
  });
});

describe("the panel", () => {
  it("and the rest of Mix pass axe with everything open", async () => {
    withBus({ autoMatch: RECORD });
    await mounted();
    slot();
    for (const button of screen.getAllByRole("button", {
      name: /^More for /,
    })) {
      fireEvent.click(button);
    }
    for (const button of screen.getAllByRole("button", { name: /cut off$/ })) {
      fireEvent.click(button);
    }
    await accessible(screen.getByRole("main"));
  });

  it("keeps all settings open or closed while the app runs", async () => {
    withBus();
    let panel = await mounted(false);
    expect(within(panel).queryByRole("group", { name: "Timing" })).toBeNull();
    await accessible(panel);
    await click(panel, "Show all settings");
    expect(group(panel, "Timing")).toBeVisible();
    cleanup();
    panel = await mounted(false);
    expect(group(panel, "Timing")).toBeVisible();
    await click(panel, "Hide all settings");
    expect(within(panel).queryByRole("group", { name: "Timing" })).toBeNull();
  });

  it("dismisses a warning until the next match, and stores nothing", async () => {
    const MISSED = /the closest threshold was used/;
    withBus({ autoMatch: RECORD });
    const panel = await mounted(false);
    await savedBus();
    invoke.mockClear();
    fireEvent.click(within(panel).getByRole("button", { name: /^Dismiss/ }));
    expect(within(panel).queryByText(MISSED)).toBeNull();
    await settle(600);
    expect(calls("project_save")).toEqual([]);
    await click(panel, "Match to song");
    await emit("job://done", {
      jobId: "j1",
      result: {
        patch: {},
        record: { ...RECORD, ranAt: "2026-12-25T10:00:00.000Z" },
      },
    });
    expect(within(panel).getByText(MISSED)).toBeVisible();
  });

  it("ends the tempo warning with a tempo that fits the loop, and has no Dismiss for it", async () => {
    const record = { ...RECORD, warnings: ["tempo-mismatch" as const] };
    withBus({ autoMatch: record });
    const loop = disk.tracks[2]?.drumLoop;
    if (!loop) throw new Error("no loop");
    loop.loopBpm = 85;
    let panel = await mounted(false);
    expect(within(panel).getByRole("status")).toBeVisible();
    expect(
      within(panel).queryByRole("button", { name: /^Dismiss/ }),
    ).toBeNull();
    cleanup();
    disk = { ...disk, bpm: { ...disk.bpm, value: 85.5 } };
    panel = await mounted(false);
    expect(within(panel).queryByRole("status")).toBeNull();
  });
});
