/** The Mix screen (SPEC §5.3, §5.5) over fake Web Audio and a fake core. */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProjectDocument, Track } from "../../../contracts/src/project";
import { contexts, FakeContext } from "../prep/fakeAudio";
import { row, wav } from "../prep/playbackHelpers";
import Mix from "./Mix";
import { resetMonitor } from "./monitorPreference";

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

// What the graph is told to say when a part of the Hybrid Bus cannot sound (§5.5).
const busError = vi.hoisted(() => ({
  tell: null as ((message: string) => void) | null,
}));
vi.mock("./graph", async (original) => {
  const real = await original<typeof import("./graph")>();
  return {
    ...real,
    buildMixGraph: (...args: Parameters<typeof real.buildMixGraph>) => {
      busError.tell = args[3] ?? null;
      return real.buildMixGraph(...args);
    },
  };
});

function track(id: string, patch: Partial<Track> = {}): Track {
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
    ...patch,
  };
}

/** The core: it holds the document and accepts every save. */
let disk: ProjectDocument;
let revision = 0;
const fetched: string[] = [];

beforeEach(() => {
  resetMonitor();
  contexts.length = 0;
  fetched.length = 0;
  events.clear();
  revision = 0;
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
  invoke.mockReset();
  invoke.mockImplementation((command: string, args: unknown) => {
    if (command === "project_open") return Promise.resolve(disk);
    if (command === "project_save") {
      disk = (args as { doc: ProjectDocument }).doc;
      return Promise.resolve({ saved: true, updatedAt: `r${++revision}` });
    }
    if (command === "prep_tracks") {
      return Promise.resolve(
        ["drums", "bass"].map((id) => ({
          ...row(id),
          lufsI: { raw: -18, prepped: -12 },
        })),
      );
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

async function mounted(coreWrites = 0) {
  const view = render(<Mix projectId="p" coreWrites={coreWrites} />);
  await screen.findByRole("group", { name: "Drums" });
  await settle();
  return view;
}

const strip = (name = "Drums") => within(screen.getByRole("group", { name }));
const slider = (name: string) => screen.getByRole("slider", { name });
/** Raw/Prep and Trim are behind the strip's "More". */
const more = (name = "Drums"): void => {
  fireEvent.click(screen.getByRole("button", { name: `More for ${name}` }));
};
/** A cut's frequency can be set while it is on. */
const cutsOn = (): void => {
  for (const name of ["Low cut off", "High cut off"]) {
    fireEvent.click(strip().getByRole("button", { name }));
  }
};
const saved = (id = "drums"): Track =>
  disk.tracks.find((t) => t.id === id) as Track;
const autosaved = (check: () => void): Promise<unknown> =>
  vi.waitFor(check, { timeout: 2000 });
const press = async (key: string, code = key): Promise<void> => {
  await act(async () => {
    fireEvent.keyDown(document.body, { key, code });
  });
};

async function type(name: string, text: string): Promise<void> {
  fireEvent.click(
    screen.getByRole("button", { name: new RegExp(`^Type ${name}, `) }),
  );
  const field = screen.getByRole("textbox", { name });
  fireEvent.change(field, { target: { value: text } });
  fireEvent.keyDown(field, { key: "Enter" });
}

it("has a strip per track, an output meter and a memory readout", async () => {
  await mounted();
  expect(screen.queryByRole("slider", { name: "Drums trim" })).toBeNull();
  more();
  cutsOn();
  for (const name of [
    "Drums trim",
    "Drums fader",
    "Drums pan",
    "Drums low cut frequency",
    "Drums high cut frequency",
  ]) {
    expect(slider(name)).toBeInTheDocument();
  }
  expect(
    screen.getByRole("meter", { name: "Output level" }),
  ).toBeInTheDocument();
  // Both variants of both tracks, four stereo frames each: read ahead within the budget.
  expect(fetched).toHaveLength(4);
  expect(screen.getByText(/Memory/)).toHaveTextContent("Memory: 0 MB");
});

it("has no memory readout in a release build", async () => {
  vi.stubEnv("DEV", false);
  await mounted();
  expect(screen.queryByText(/Memory/)).toBeNull();
  vi.unstubAllEnvs();
});

it("says next to Play that the audio is loading, until it is", async () => {
  let load: () => void = () => undefined;
  const ready = new Promise<void>((done) => {
    load = done;
  });
  const real = fetch;
  vi.stubGlobal("fetch", async (url: string) => {
    await ready;
    return real(url);
  });
  await mounted();
  const note = screen.getByText("Loading audio…");
  expect(note.closest(".transport")).toContainElement(
    screen.getByRole("button", { name: "Play" }),
  );
  load();
  await vi.waitFor(() =>
    expect(screen.queryByText("Loading audio…")).toBeNull(),
  );
});

describe("typed values", () => {
  it.each([
    ["Drums trim", "40", "trimDb", 12],
    ["Drums trim", "-200", "trimDb", -60],
    ["Drums fader", "+20", "faderDb", 6],
    ["Drums fader", "-inf", "faderDb", null],
    ["Drums fader", "−6.5 dB", "faderDb", -6.5],
    ["Drums pan", "L40", "pan", -0.4],
    ["Drums pan", "500", "pan", 1],
  ] as const)("%s %s is saved clamped", async (name, text, field, value) => {
    await mounted();
    more();
    await type(name, text);
    await autosaved(() => expect(saved()[field]).toEqual(value));
  });

  it("reads a frequency in kHz, inside the filter's range", async () => {
    await mounted();
    cutsOn();
    await type("Drums high cut frequency", "6k");
    await autosaved(() => expect(saved().lpf.freqHz).toBe(6000));
    await type("Drums low cut frequency", "5");
    await autosaved(() => expect(saved().hpf.freqHz).toBe(20));
  });

  it("ignores what is not a number", async () => {
    await mounted();
    more();
    await type("Drums trim", "loud");
    expect(slider("Drums trim")).toHaveAttribute("aria-valuenow", "0");
  });
});

describe("a fader", () => {
  it("drags, finer with Shift, and undoes the whole drag at once", async () => {
    await mounted();
    const fader = slider("Drums fader");
    fireEvent.pointerDown(fader, { clientY: 200, pointerId: 1, button: 0 });
    fireEvent.pointerMove(fader, { clientY: 220, pointerId: 1 });
    const coarse = Number(fader.getAttribute("aria-valuenow"));
    expect(coarse).toBeLessThan(-5);
    fireEvent.pointerMove(fader, {
      clientY: 240,
      pointerId: 1,
      shiftKey: true,
    });
    const fine = Number(fader.getAttribute("aria-valuenow"));
    expect(coarse - fine).toBeCloseTo(-coarse / 10, 0);
    fireEvent.pointerUp(fader, { pointerId: 1 });
    fireEvent.keyDown(window, { key: "z", code: "KeyZ", metaKey: true });
    expect(fader).toHaveAttribute("aria-valuenow", "0");
  });

  it("steps with the arrows and returns to its default on a double click", async () => {
    await mounted();
    more();
    const trim = slider("Drums trim");
    fireEvent.keyDown(trim, { key: "ArrowDown" });
    fireEvent.keyDown(trim, { key: "ArrowDown", shiftKey: true });
    expect(trim).toHaveAttribute("aria-valuenow", "-0.6");
    fireEvent.doubleClick(trim);
    expect(trim).toHaveAttribute("aria-valuenow", "0");
  });
});

it("switches a cut on, says its frequency, and that a high one cuts a lot", async () => {
  await mounted();
  fireEvent.click(strip().getByRole("button", { name: "Low cut off" }));
  await autosaved(() => expect(saved().hpf.enabled).toBe(true));
  expect(strip().queryByText("Cuts a lot")).toBeNull();
  await type("Drums low cut frequency", "300");
  expect(strip().queryByText("Cuts a lot")).toBeNull();
  await type("Drums low cut frequency", "301");
  expect(strip().getByText("Cuts a lot")).toBeVisible();
  const on = strip().getByRole("button", { name: "Low cut 301 Hz" });
  expect(on).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(on);
  await autosaved(() =>
    expect(saved().hpf).toEqual({ enabled: false, freqHz: 301 }),
  );
});

it("mutes and solos through the document, with M and S on the focused strip", async () => {
  await mounted();
  fireEvent.click(screen.getByRole("button", { name: "Solo Drums" }));
  await autosaved(() => expect(saved().solo).toBe(true));
  expect(screen.getByText("Silenced by solo")).toBeInTheDocument();
  await act(async () => {
    fireEvent.keyDown(screen.getByRole("group", { name: "Drums" }), {
      key: "m",
    });
  });
  await autosaved(() =>
    expect(saved()).toMatchObject({ solo: false, mute: true }),
  );
  fireEvent.keyDown(window, { key: "z", code: "KeyZ", metaKey: true });
  await autosaved(() =>
    expect(saved()).toMatchObject({ solo: true, mute: false }),
  );
});

describe("Raw/Prep", () => {
  it("swaps under a running transport, saved in the document", async () => {
    await mounted();
    more();
    await press(" ", "Space");
    await settle();
    const ctx = contexts[0] as FakeContext;
    const [drums, bass] = ctx.sources;
    expect(ctx.sources).toHaveLength(2);

    await act(async () => {
      fireEvent.click(strip().getByRole("radio", { name: "Raw" }));
    });
    await settle();
    expect(ctx.sources).toHaveLength(3);
    expect(drums?.stop).toHaveBeenCalled();
    expect(bass?.stop).not.toHaveBeenCalled();
    await autosaved(() => expect(saved().variant).toBe("raw"));
  });

  it("with ⌥ held, plays at the quieter file's loudness until ⌥ is let go", async () => {
    await mounted();
    more();
    await press(" ", "Space");
    await settle();
    const ctx = contexts[0] as FakeContext;
    await act(async () => {
      fireEvent.click(strip().getByRole("radio", { name: "Raw" }));
    });
    await settle();
    await act(async () => {
      fireEvent.click(strip().getByRole("radio", { name: "Prep" }), {
        altKey: true,
      });
    });
    await settle();
    // Prep is 6 dB louder than Raw.
    const level = ctx.gains.at(-1);
    const [matched] = level?.gain.linearRampToValueAtTime.mock.lastCall ?? [];
    expect(matched).toBeCloseTo(0.501, 3);
    await act(async () => {
      fireEvent.keyUp(window, { key: "Alt" });
    });
    expect(level?.gain.setTargetAtTime.mock.lastCall?.[0]).toBe(1);
  });
});

it("acts on the focused timeline row with M", async () => {
  await mounted();
  const row = screen.getByRole("listitem", { name: "Drums timeline row" });
  row.focus();
  expect(document.activeElement).toBe(row);
  fireEvent.keyDown(row, { key: "m", code: "KeyM" });
  await autosaved(() => expect(saved().mute).toBe(true));
});

it("plays and pauses with Space and returns to the start with Enter", async () => {
  await mounted();
  await press(" ", "Space");
  expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();
  await press(" ", "Space");
  await press("Enter");
  expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();
});

describe("the first-beat marker", () => {
  it("is nudged by a millisecond, by button and by arrow key", async () => {
    await mounted();
    fireEvent.click(
      screen.getByRole("button", { name: "First beat 1 ms later" }),
    );
    fireEvent.keyDown(slider("First beat"), { key: "ArrowRight" });
    await autosaved(() => expect(disk.bpm.firstBeatSec).toBe(0.002));
    fireEvent.click(
      screen.getByRole("button", { name: "First beat 1 ms earlier" }),
    );
    await autosaved(() => expect(disk.bpm.firstBeatSec).toBe(0.001));
  });

  it("is dragged along the timeline, one undo step", async () => {
    await mounted();
    const marker = slider("First beat");
    vi.spyOn(
      marker.parentElement as HTMLElement,
      "getBoundingClientRect",
    ).mockReturnValue({ left: 100, width: 400 } as DOMRect);
    fireEvent.pointerDown(marker, { clientX: 100, pointerId: 1, button: 0 });
    fireEvent.pointerMove(marker, { clientX: 200, pointerId: 1 });
    fireEvent.pointerMove(marker, { clientX: 300, pointerId: 1 });
    fireEvent.pointerUp(marker, { pointerId: 1 });
    // The stems are 10 s long.
    await autosaved(() => expect(disk.bpm.firstBeatSec).toBe(5));
    fireEvent.keyDown(window, { key: "z", code: "KeyZ", metaKey: true });
    await autosaved(() => expect(disk.bpm.firstBeatSec).toBe(0));
  });
});

it("seeks exactly where clicked, with Snap on too", async () => {
  await mounted();
  const wave = screen.getByRole("img", { name: "Drums waveform" })
    .parentElement as HTMLElement;
  vi.spyOn(wave, "getBoundingClientRect").mockReturnValue({
    left: 0,
    width: 1000,
  } as DOMRect);
  const position = () => screen.getByRole("timer", { name: "Position" });
  fireEvent.click(wave, { clientX: 290 });
  await press(" ", "Space");
  await settle();
  const ctx = contexts[0] as FakeContext;
  expect(ctx.sources[0]?.start).toHaveBeenLastCalledWith(2.05, 2.9);
  await press(" ", "Space");
  fireEvent.click(screen.getByRole("button", { name: "Snap" }));
  fireEvent.click(wave, { clientX: 290 });
  await press(" ", "Space");
  await settle();
  expect(ctx.sources.at(-1)?.start).toHaveBeenLastCalledWith(2.05, 2.9);
  expect(position()).toBeInTheDocument();
});

describe("a Hybrid Bus part that cannot sound", () => {
  it("is shown as an error with a way on, never played on unseen", async () => {
    await mounted();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Play" }));
    });
    expect(busError.tell).not.toBeNull();
    act(() => {
      busError.tell?.(
        "The Hybrid Bus could not start its glue compressor, so the mix plays without it.",
      );
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "could not start its glue compressor",
    );
    expect(
      screen.getByRole("button", { name: "Copy diagnostics" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("after the core wrote the project", () => {
  const coreWrites = (): void => {
    disk = {
      ...disk,
      bpm: { value: 90, source: "user", firstBeatSec: 0 },
      updatedAt: "core",
    };
  };
  const reloaded = async (): Promise<void> => {
    await vi.waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("project_open", expect.anything()),
    );
    await settle();
  };
  const undo = (): void => {
    fireEvent.keyDown(window, { key: "z", code: "KeyZ", metaKey: true });
  };

  async function edited(): Promise<ReturnType<typeof mounted>> {
    const view = await mounted();
    more();
    fireEvent.doubleClick(slider("Drums trim"));
    fireEvent.keyDown(slider("Drums trim"), { key: "ArrowUp" });
    await autosaved(() => expect(saved().trimDb).toBe(0.5));
    return view;
  }

  it("reloads on a tempo change, and has nothing left to undo", async () => {
    const view = await edited();
    coreWrites();
    invoke.mockClear();
    view.rerender(<Mix projectId="p" coreWrites={1} />);
    await reloaded();
    undo();
    expect(slider("Drums trim")).toHaveAttribute("aria-valuenow", "0.5");
  });

  it.each(["job://stems", "job://done", "job://error"])(
    "reloads on %s",
    async (name) => {
      await edited();
      coreWrites();
      invoke.mockClear();
      await act(async () => {
        events.get(name)?.forEach((handler) => {
          handler({ payload: { jobId: "1" } });
        });
      });
      await reloaded();
      undo();
      expect(slider("Drums trim")).toHaveAttribute("aria-valuenow", "0.5");
    },
  );
});

it("says what to do while there are no stems", async () => {
  disk = { ...disk, tracks: [] };
  render(<Mix projectId="p" coreWrites={0} />);
  expect(await screen.findByText(/Separate the track on Split/)).toBeVisible();
});

describe("the monitor section", () => {
  const output = () =>
    within(screen.getByRole("group", { name: "Mix output" }));
  const mode = (name: string) => output().getByRole("radio", { name });
  const badges = () => screen.queryAllByRole("status");

  it("stands at the far right, outside the strips that scroll, with the correlation meter before the control", async () => {
    await mounted();
    const mixer = screen.getByRole("region", { name: "Mixer" });
    expect([...mixer.children]).toEqual([
      screen.getByRole("group", { name: "Channel strips" }),
      screen.getByRole("group", { name: "Mix output" }),
    ]);
    for (const name of ["Stereo", "Mono", "Phone", "Side"]) {
      expect(mode(name)).toBeInTheDocument();
    }
    expect(mode("Stereo")).toBeChecked();
    expect(
      output()
        .getByRole("meter", { name: "Correlation" })
        .compareDocumentPosition(
          output().getByRole("group", { name: "Monitor" }),
        ),
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(badges()).toHaveLength(0);
  });

  it("shows an amber badge at the output and on the transport bar in any other mode", async () => {
    await mounted();
    fireEvent.click(mode("Mono"));
    expect(badges().map((b) => b.textContent)).toEqual([
      "MONITOR: MONO",
      "MONITOR: MONO",
    ]);
    expect(
      document.querySelector(".transport")?.contains(badges()[0] ?? null),
    ).toBe(true);
    expect(output().getByRole("status")).toBeInTheDocument();
    fireEvent.click(mode("Side"));
    expect(badges()[0]).toHaveTextContent("MONITOR: SIDE-ONLY");
    fireEvent.click(mode("Stereo"));
    expect(badges()).toHaveLength(0);
  });

  it("is chosen with ⌥1 to ⌥4, by the key and not by the character it types", async () => {
    await mounted();
    const alt = async (code: string, key = "¡"): Promise<void> => {
      await act(async () => {
        fireEvent.keyDown(document.body, { key, code, altKey: true });
      });
    };
    await alt("Digit2");
    expect(mode("Mono")).toBeChecked();
    await alt("Digit3", "£");
    expect(mode("Phone")).toBeChecked();
    await alt("Digit4");
    expect(mode("Side")).toBeChecked();
    await alt("Digit1");
    expect(mode("Stereo")).toBeChecked();
    // Not without ⌥, and not with ⌘ too.
    await press("2", "Digit2");
    expect(mode("Stereo")).toBeChecked();
    await act(async () => {
      fireEvent.keyDown(document.body, {
        code: "Digit2",
        altKey: true,
        metaKey: true,
      });
    });
    expect(mode("Stereo")).toBeChecked();
  });

  it("offers Phone's 4 or 8 kHz and Side-Only's +6 dB where they apply", async () => {
    await mounted();
    expect(output().queryByRole("combobox")).toBeNull();
    fireEvent.click(mode("Phone"));
    const band = output().getByRole("combobox", {
      name: "Phone high cut",
    });
    expect(band).toHaveValue("4000");
    fireEvent.change(band, { target: { value: "8000" } });
    expect(band).toHaveValue("8000");
    fireEvent.click(mode("Side"));
    expect(output().queryByRole("combobox")).toBeNull();
    fireEvent.click(output().getByRole("checkbox", { name: "+6 dB" }));
    expect(output().getByRole("checkbox", { name: "+6 dB" })).toBeChecked();
  });

  it("is an app preference: not in the project, and Stereo again on a launch", async () => {
    const view = await mounted();
    invoke.mockClear();
    fireEvent.click(mode("Mono"));
    await settle();
    expect(invoke.mock.calls.map(([command]) => command)).not.toContain(
      "project_save",
    );
    expect(JSON.stringify(disk)).not.toMatch(/monitor/i);
    // Leaving the screen keeps it, as the app keeps its preferences; a launch resets them.
    view.unmount();
    await mounted();
    expect(mode("Mono")).toBeChecked();
    resetMonitor();
    cleanup();
    await mounted();
    expect(mode("Stereo")).toBeChecked();
  });

  it("puts the monitor last in the graph and leaves the meters before it", async () => {
    await mounted();
    const ctx = contexts[0] as FakeContext;
    // The master bus no longer goes straight to the speakers; the monitor does.
    const [master] = ctx.gains;
    expect(master?.disconnect).toHaveBeenCalledWith(ctx.destination);
    expect(
      ctx.gains.some((g) =>
        g.connect.mock.calls.some(([to]) => to === ctx.destination),
      ),
    ).toBe(true);
  });

  it("reads the correlation of the program from its own tap on the master bus", async () => {
    await mounted();
    await press(" ", "Space");
    await settle();
    const ctx = contexts[0] as FakeContext;
    act(() => {
      ctx.meters.forEach((m) =>
        m.port.onmessage?.({
          data: { peak: 0.5, rms: 0.3, correlation: -0.4 },
        }),
      );
    });
    const meter = screen.getByRole("meter", { name: "Correlation" });
    expect(meter).toHaveAttribute("aria-valuetext", "-0.40");
    expect(
      meter.querySelector<HTMLElement>(".correlation-fill")?.style,
    ).toMatchObject({
      left: "30%",
      width: "20%",
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    });
    expect(meter).toHaveAttribute("aria-valuetext", "0.00");
  });
});
