import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import axe from "axe-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  DrumLoop,
  ProjectDocument,
  Track,
} from "../../../contracts/src/project";
import type { DocumentStore } from "../documentStore";
import { PrimaryScope } from "../primary";
import type { TrackFile } from "../prep/types";
import type { Transport } from "../usePlayback";
import { DrumLoopSlotView, type AB, type SlotProps } from "./DrumLoopSlot";
import { useDrumLoop } from "./useDrumLoop";

const invoke = vi.hoisted(() => vi.fn());
const open = vi.hoisted(() => vi.fn());
const handlers = vi.hoisted(
  () => new Map<string, Set<(e: { payload: unknown }) => void>>(),
);
vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  convertFileSrc: (path: string) => `asset://${path}`,
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string, handler: (e: { payload: unknown }) => void) => {
    const all = handlers.get(name) ?? new Set();
    handlers.set(name, all.add(handler));
    return Promise.resolve(() => all.delete(handler));
  },
}));

const emit = (name: string, payload: object): void => {
  act(() => {
    handlers.get(name)?.forEach((h) => {
      h({ payload });
    });
  });
};

const FILE: TrackFile = {
  name: "break",
  wav: "/p/layers/loop.wav",
  channels: 2,
  frames: 88_200,
  sampleRate: 44_100,
  peaks: [256, 1024, 4096].map((spp) => ({
    spp,
    path: `/p/cache/peaks/loop.${String(spp)}.peaks`,
  })),
};

function track(id: string, over: Partial<Track> = {}): Track {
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
    lpf: { enabled: false, freqHz: 20000 },
    mute: false,
    solo: false,
    offsetSec: 0,
    loop: { enabled: false },
    ...over,
  };
}

const ALIGN: NonNullable<DrumLoop["align"]> = {
  lagSec: 0.2,
  confidence: 0.87,
  method: "auto",
  alternatives: [0.2, 0.31, 0.42],
};

function docWith(loop?: Partial<DrumLoop>): ProjectDocument {
  const tracks = [track("no_drums"), track("drums.guide", { mute: true })];
  if (loop) {
    const drumLoop: DrumLoop = {
      guideTrackId: "drums.guide",
      align: null,
      nudgeMs: 0,
      seam: { mode: "fade", samples: 220 },
      ...loop,
    };
    tracks.push(
      track("loop", {
        kind: "aux",
        name: "break_92bpm",
        file: "layers/loop.wav",
        trimDb: -6,
        loop: { enabled: true },
        drumLoop,
      }),
    );
  }
  return {
    schemaVersion: 7,
    bpm: { value: 92, source: "manual", firstBeatSec: 0 },
    tracks,
  } as unknown as ProjectDocument;
}

const store = {
  subscribe: vi.fn(() => () => undefined),
  expectCoreWrite: vi.fn(),
  cancelCoreWrite: vi.fn(),
  load: vi.fn(() => Promise.resolve()),
  flush: vi.fn(() => Promise.resolve()),
  snapshot: vi.fn((): { doc: ProjectDocument | null } => ({ doc: null })),
};

/** The slot with commands of its own, as a screen gives it them. */
function DrumLoopSlot({ store, ...props }: SlotProps): React.JSX.Element {
  const commands = useDrumLoop(props.projectId, store);
  return <DrumLoopSlotView {...props} commands={commands} />;
}

const TRANSPORT: Transport = {
  duration: 10,
  seek: vi.fn(),
  watch: (w) => {
    w(0);
    return () => undefined;
  },
};

function shown(
  doc: ProjectDocument,
  ab: AB | null = { value: "loop", set: vi.fn() },
): {
  ab: AB | null;
  container: HTMLElement;
  update: (d: ProjectDocument) => void;
} {
  const tree = (d: ProjectDocument): React.JSX.Element => (
    <PrimaryScope>
      <DrumLoopSlot
        projectId="p"
        doc={d}
        store={store as unknown as DocumentStore}
        file={d.tracks.some((t) => t.drumLoop) ? FILE : null}
        transport={TRANSPORT}
        ab={ab}
      />
    </PrimaryScope>
  );
  const view = render(tree(doc));
  return {
    ab,
    container: view.container,
    update: (d) => {
      view.rerender(tree(d));
    },
  };
}

/** The accessibility check of §7: axe over the rendered slot (contrast needs real layout). */
async function accessible(container: HTMLElement): Promise<void> {
  const result = await axe.run(container, {
    rules: { "color-contrast": { enabled: false } },
  });
  expect(
    result.violations.map((v) => `${v.id}: ${v.nodes[0]?.html ?? ""}`),
  ).toEqual([]);
}

beforeEach(() => {
  handlers.clear();
  invoke.mockReset();
  open.mockReset();
  Object.values(store).forEach((fn) => fn.mockClear());
  invoke.mockImplementation((cmd: string) =>
    cmd.startsWith("drum_loop_align") || cmd === "drum_loop_load"
      ? Promise.resolve({ jobId: "j1" })
      : Promise.resolve(undefined),
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve({ ok: true, arrayBuffer: () => new ArrayBuffer(64) }),
    ),
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    fillRect: vi.fn(),
    clearRect: vi.fn(),
    fillStyle: "",
  } as unknown as CanvasRenderingContext2D);
});

const slot = (): HTMLElement =>
  screen.getByRole("region", { name: "New drums controls" });

describe("the Drum Loop slot, state by state", () => {
  it("Empty: says so and offers to load a loop", async () => {
    const { container } = shown(docWith());
    expect(slot()).toHaveTextContent("empty");
    expect(screen.getByRole("button", { name: "Load loop…" })).toBeEnabled();
    expect(
      screen.queryByRole("radiogroup", { name: "Guide or loop" }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Auto-align" })).toBeNull();
    await accessible(container);
  });

  it("Loading: a status and progress, and the button waits", async () => {
    open.mockResolvedValue("/Users/me/break_92bpm.wav");
    const { container } = shown(docWith());
    fireEvent.click(screen.getByRole("button", { name: "Load loop…" }));
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("drum_loop_load", {
        projectId: "p",
        path: "/Users/me/break_92bpm.wav",
      }),
    );
    expect(await screen.findByText("Loading the loop…")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Load loop…" })).toBeDisabled();
    emit("job://progress", { jobId: "j1", phase: "checking", pct: 40 });
    expect(
      screen.getByRole("progressbar", { name: "Loop progress" }),
    ).toHaveValue(40);
    // The core writes the document first; the store takes it as one undo step.
    expect(store.expectCoreWrite).toHaveBeenCalled();
    await accessible(container);
  });

  it("Loading ends with the bar-length warning the core has, and the tempo badge comes from the document", async () => {
    open.mockResolvedValue("/x/break.wav");
    const { update } = shown(docWith());
    fireEvent.click(screen.getByRole("button", { name: "Load loop…" }));
    await screen.findByText("Loading the loop…");
    emit("job://done", {
      jobId: "j1",
      result: {
        id: "loop",
        bars: 2,
        loopBpm: 92.4,
        warnings: ["The loop is 3% longer than 2 bars."],
      },
    });
    await vi.waitFor(() => expect(store.load).toHaveBeenCalled());
    expect(
      screen.getByText("The loop is 3% longer than 2 bars."),
    ).toBeInTheDocument();
    // The job's own result is not what the badge reads: only the document is.
    expect(screen.queryByText(/BPM/)).toBeNull();
    update(docWith({ loopBpm: 92.4 }));
    expect(screen.getByText("92.4 BPM · 0.4% off")).toBeInTheDocument();
    await vi.waitFor(() =>
      expect(screen.queryByText("Loading the loop…")).toBeNull(),
    );
  });

  it("shows the loop's tempo again after a reopen, and none for a loop saved without one", () => {
    shown(docWith({ loopBpm: 92.4 }));
    expect(screen.getByText("92.4 BPM · 0.4% off")).toBeInTheDocument();
    cleanup();
    shown(docWith({}));
    expect(screen.queryByText(/BPM/)).toBeNull();
  });

  it("blocks a loop more than 1% off the tempo, with the core's message", async () => {
    open.mockResolvedValue("/x/fast.wav");
    const { container } = shown(docWith());
    fireEvent.click(screen.getByRole("button", { name: "Load loop…" }));
    await screen.findByText("Loading the loop…");
    emit("job://error", {
      jobId: "j1",
      code: "E_LOOP_TEMPO",
      message: "This loop is at 104 BPM, 13% off the project's 92 BPM.",
      retryable: false,
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This loop is at 104 BPM, 13% off the project's 92 BPM.",
    );
    expect(screen.getByText("Tempo off")).toBeInTheDocument();
    expect(store.cancelCoreWrite).toHaveBeenCalled();
    // Nothing was kept: still empty, and another loop can be tried.
    expect(slot()).toHaveTextContent("empty");
    expect(screen.getByRole("button", { name: "Load loop…" })).toBeEnabled();
    await accessible(container);
  });

  it("does not load when the file dialog is dismissed", async () => {
    open.mockResolvedValue(null);
    shown(docWith());
    fireEvent.click(screen.getByRole("button", { name: "Load loop…" }));
    await vi.waitFor(() => expect(open).toHaveBeenCalled());
    expect(invoke).not.toHaveBeenCalledWith(
      "drum_loop_load",
      expect.anything(),
    );
  });

  it("asks for a WAV or AIFF", async () => {
    open.mockResolvedValue(null);
    shown(docWith());
    fireEvent.click(screen.getByRole("button", { name: "Load loop…" }));
    await vi.waitFor(() => expect(open).toHaveBeenCalled());
    expect(open).toHaveBeenCalledWith({
      filters: [{ name: "WAV or AIFF", extensions: ["wav", "aif", "aiff"] }],
    });
  });

  it("Loaded: the loop's name, its waveform, A/B, Auto-align and no badge yet", async () => {
    const { container } = shown(docWith({}));
    expect(slot()).toHaveTextContent("break_92bpm");
    expect(slot()).toHaveTextContent("not aligned");
    expect(screen.getByRole("button", { name: "Auto-align" })).toBeEnabled();
    expect(screen.queryByText(/Locked/)).toBeNull();
    expect(
      screen.getByRole("img", { name: "New drums waveform" }),
    ).toBeInTheDocument();
    await accessible(container);
  });

  it("Aligning: runs the engine, shows progress, and takes the document when it is done", async () => {
    const { container } = shown(docWith({}));
    fireEvent.click(screen.getByRole("button", { name: "Auto-align" }));
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("drum_loop_align", {
        projectId: "p",
      }),
    );
    expect(await screen.findByText("Aligning…")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Auto-align" })).toBeDisabled();
    await accessible(container);
    emit("job://done", {
      jobId: "j1",
      result: { ...ALIGN, applied: true },
    });
    await vi.waitFor(() => expect(store.load).toHaveBeenCalled());
    await vi.waitFor(() => expect(screen.queryByText("Aligning…")).toBeNull());
  });

  it("Aligned: the Locked badge with the confidence", async () => {
    const { container } = shown(docWith({ align: { ...ALIGN } }));
    expect(screen.getByText("Locked · 87%")).toBeInTheDocument();
    expect(screen.queryByText(/check by ear/)).toBeNull();
    await accessible(container);
  });

  it("AlignUncertain: says to check by ear and offers the top-3 lags as one-click picks", async () => {
    const align = { ...ALIGN, confidence: 0.31, lagSec: 0 };
    const { container } = shown(docWith({ align }));
    expect(screen.getByRole("status")).toHaveTextContent(
      "Couldn't lock reliably, check by ear",
    );
    // The status line replaces the badge (§5.3): no "Picked" or "Locked" while it is unpicked.
    expect(screen.queryByText(/Locked|Picked|Set by hand/)).toBeNull();
    const picks = screen.getAllByRole("button", { name: /^Use lag / });
    expect(picks.map((b) => b.textContent)).toEqual([
      "+200 ms",
      "+310 ms",
      "+420 ms",
    ]);
    await accessible(container);

    fireEvent.click(screen.getByRole("button", { name: "Use lag +310 ms" }));
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("drum_loop_align", {
        projectId: "p",
        lagSec: 0.31,
      }),
    );
  });

  it("a picked lag is Aligned again, and the badge says Picked without a percentage", () => {
    shown(docWith({ align: { ...ALIGN, confidence: 0.31, lagSec: 0.31 } }));
    expect(screen.getByText("Picked")).toBeInTheDocument();
    expect(screen.queryByText(/check by ear/)).toBeNull();
  });

  it("a nudge makes the placement the user's own", () => {
    shown(docWith({ align: { ...ALIGN, method: "manual" }, nudgeMs: 7 }));
    expect(screen.getByText("Set by hand")).toBeInTheDocument();
  });

  it("shows why an alignment failed and lets the user try again", async () => {
    shown(docWith({}));
    fireEvent.click(screen.getByRole("button", { name: "Auto-align" }));
    await screen.findByText("Aligning…");
    emit("job://error", {
      jobId: "j1",
      code: "E_ALIGN_FAILED",
      message: "The engine stopped.",
      retryable: true,
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The engine stopped.",
    );
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Auto-align" })).toBeEnabled();
  });
});

describe("Guide | Loop", () => {
  it("is one choice of two, reading what is heard", () => {
    shown(docWith({}), { value: "loop", set: vi.fn() });
    const group = screen.getByRole("radiogroup", { name: "Guide or loop" });
    expect(group).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Loop" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "Guide" })).not.toBeChecked();
  });

  it("asks the screen to switch, and claims nothing when neither is heard", () => {
    const set = vi.fn();
    shown(docWith({}), { value: null, set });
    expect(screen.getByRole("radio", { name: "Loop" })).not.toBeChecked();
    expect(screen.getByRole("radio", { name: "Guide" })).not.toBeChecked();
    fireEvent.click(screen.getByRole("radio", { name: "Guide" }));
    expect(set).toHaveBeenCalledWith("guide");
  });
});

describe("nudge", () => {
  const key = (name: string, init: KeyboardEventInit = {}): void => {
    fireEvent.keyDown(screen.getByRole("spinbutton", { name: "Loop nudge" }), {
      key: name,
      ...init,
    });
  };

  it("reads in milliseconds, within ±50", () => {
    shown(docWith({ nudgeMs: -12 }));
    const nudge = screen.getByRole("spinbutton", { name: "Loop nudge" });
    expect(nudge).toHaveAttribute("aria-valuemin", "-50");
    expect(nudge).toHaveAttribute("aria-valuemax", "50");
    expect(nudge).toHaveAttribute("aria-valuenow", "-12");
    expect(nudge).toHaveAttribute("aria-valuetext", "-12 ms");
  });

  it("steps 1 ms with the arrows and 10 ms with Shift", async () => {
    const { update } = shown(docWith({ nudgeMs: 3 }));
    key("ArrowRight");
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("drum_loop_set_nudge", {
        projectId: "p",
        ms: 4,
      }),
    );
    // The core wrote it, the store read the document: the nudge is now the document's.
    await vi.waitFor(() => expect(store.load).toHaveBeenCalled());
    update(docWith({ nudgeMs: 4 }));
    key("ArrowLeft", { shiftKey: true });
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("drum_loop_set_nudge", {
        projectId: "p",
        ms: -6,
      }),
    );
  });

  it("counts a key held down from what was asked, not from the document that lags", async () => {
    store.load.mockImplementation(() => new Promise<void>(() => undefined));
    shown(docWith({ nudgeMs: 0 }));
    key("ArrowRight");
    key("ArrowRight");
    key("ArrowRight", { shiftKey: true });
    const nudge = screen.getByRole("spinbutton", { name: "Loop nudge" });
    expect(nudge).toHaveAttribute("aria-valuenow", "12");
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("drum_loop_set_nudge", {
        projectId: "p",
        ms: 1,
      }),
    );
    store.load.mockImplementation(() => Promise.resolve());
  });

  it("stops at the limit", async () => {
    shown(docWith({ nudgeMs: 48 }));
    key("ArrowRight", { shiftKey: true });
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("drum_loop_set_nudge", {
        projectId: "p",
        ms: 50,
      }),
    );
    invoke.mockClear();
    shown(docWith({ nudgeMs: 50 }));
    fireEvent.keyDown(
      screen.getAllByRole("spinbutton", {
        name: "Loop nudge",
      })[1] as HTMLElement,
      { key: "ArrowRight" },
    );
    expect(invoke).not.toHaveBeenCalledWith(
      "drum_loop_set_nudge",
      expect.anything(),
    );
  });

  it("has buttons too, Shift-click for 10 ms, and a reset to 0", async () => {
    shown(docWith({ nudgeMs: 5 }));
    fireEvent.click(
      screen.getByRole("button", { name: "Nudge 1 ms earlier" }),
      {
        shiftKey: true,
      },
    );
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("drum_loop_set_nudge", {
        projectId: "p",
        ms: -5,
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Reset nudge" }));
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("drum_loop_set_nudge", {
        projectId: "p",
        ms: 0,
      }),
    );
  });

  it("takes the document back after each nudge, as one step", async () => {
    shown(docWith({}));
    key("ArrowRight");
    await vi.waitFor(() => expect(store.load).toHaveBeenCalled());
    expect(store.expectCoreWrite).toHaveBeenCalled();
    expect(store.flush).toHaveBeenCalled();
  });

  it("is also there in the Aligned and Uncertain states", () => {
    shown(docWith({ align: { ...ALIGN, confidence: 0.2, lagSec: 0 } }));
    expect(
      screen.getByRole("spinbutton", { name: "Loop nudge" }),
    ).toBeInTheDocument();
  });
});

describe("Remove loop", () => {
  it("clears the loop and takes the document as one step", async () => {
    shown(docWith({}));
    fireEvent.click(screen.getByRole("button", { name: "Remove loop" }));
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("drum_loop_clear", {
        projectId: "p",
      }),
    );
    await vi.waitFor(() => expect(store.load).toHaveBeenCalled());
  });
});
