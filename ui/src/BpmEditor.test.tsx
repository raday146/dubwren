import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import BpmEditor, { tapTempo } from "./BpmEditor";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const PROJECT = "/p/loop-1a2b3c";

function mockEngine(bpm: number): void {
  invoke.mockImplementation((command: string) =>
    command === "estimate_project_bpm"
      ? Promise.resolve({
          bpm,
          confidence: 0.8,
          alternatives: [bpm / 2, bpm * 2],
        })
      : Promise.resolve(null),
  );
}

async function renderEstimated(bpm = 84): Promise<HTMLInputElement> {
  mockEngine(bpm);
  render(<BpmEditor projectDir={PROJECT} />);
  const field = await screen.findByRole("spinbutton", { name: /bpm/i });
  await vi.waitFor(() => expect(field).toHaveValue(bpm));
  return field as HTMLInputElement;
}

function typeBpm(field: HTMLElement, text: string): void {
  fireEvent.change(field, { target: { value: text } });
  fireEvent.keyDown(field, { key: "Enter" });
}

function lastSave(): unknown {
  const saves = invoke.mock.calls.filter(([c]) => c === "save_project_bpm");
  return saves.at(-1)?.[1];
}

describe("BpmEditor", () => {
  beforeEach(() => {
    invoke.mockReset();
  });

  it("estimates the tempo of the imported project and shows it as estimated", async () => {
    await renderEstimated(84);

    expect(invoke).toHaveBeenCalledWith("estimate_project_bpm", {
      projectId: "loop-1a2b3c",
    });
    expect(screen.getByText(/estimated/i)).toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalledWith(
      "save_project_bpm",
      expect.anything(),
    );
  });

  it("is labelled Tempo and says it does not change playback speed", async () => {
    const field = await renderEstimated(84);

    expect(field).toHaveAccessibleName("Tempo BPM");
    expect(field).toHaveAccessibleDescription(
      "Used for the bar grid and loops. Doesn't change playback speed.",
    );
  });

  it("halves and doubles the tempo and saves it as the user's choice", async () => {
    await renderEstimated(84);

    fireEvent.click(screen.getByRole("button", { name: "2×" }));
    expect(screen.getByRole("spinbutton", { name: /bpm/i })).toHaveValue(168);
    expect(lastSave()).toEqual({
      projectId: "loop-1a2b3c",
      value: 168,
      source: "user",
    });

    fireEvent.click(screen.getByRole("button", { name: "½×" }));
    fireEvent.click(screen.getByRole("button", { name: "½×" }));
    expect(screen.getByRole("spinbutton", { name: /bpm/i })).toHaveValue(42);
    expect(lastSave()).toEqual({
      projectId: "loop-1a2b3c",
      value: 42,
      source: "user",
    });
    expect(screen.getByText(/set by you/i)).toBeInTheDocument();
  });

  it("saves a typed tempo", async () => {
    const field = await renderEstimated(84);

    typeBpm(field, "91.5");

    expect(lastSave()).toEqual({
      projectId: "loop-1a2b3c",
      value: 91.5,
      source: "user",
    });
  });

  it("ignores a typed tempo outside the valid range", async () => {
    const field = await renderEstimated(84);

    typeBpm(field, "5000");

    expect(lastSave()).toBeUndefined();
    expect(field).toHaveValue(84);
  });

  it("derives the tempo from taps", async () => {
    vi.useFakeTimers();
    try {
      mockEngine(84);
      render(<BpmEditor projectDir={PROJECT} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const tap = screen.getByRole("button", { name: /tap/i });

      for (let i = 0; i < 4; i++) {
        fireEvent.click(tap);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(600);
        });
      }

      expect(screen.getByRole("spinbutton", { name: /bpm/i })).toHaveValue(100);
      expect(lastSave()).toEqual({
        projectId: "loop-1a2b3c",
        value: 100,
        source: "user",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores an estimate that arrives after the user typed a tempo", async () => {
    let finish: (estimate: unknown) => void = () => undefined;
    invoke.mockImplementation((command: string) =>
      command === "estimate_project_bpm"
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : Promise.resolve(null),
    );
    render(<BpmEditor projectDir={PROJECT} />);
    const field = screen.getByRole("spinbutton", { name: /bpm/i });
    typeBpm(field, "70");

    await act(async () => {
      finish({ bpm: 84, confidence: 0.8, alternatives: [] });
      await Promise.resolve();
    });

    expect(field).toHaveValue(70);
    expect(screen.getByText(/set by you/i)).toBeInTheDocument();
  });

  it("shows the user's saved tempo when the core kept it over the estimate", async () => {
    invoke.mockImplementation((command: string) =>
      command === "estimate_project_bpm"
        ? Promise.resolve({
            bpm: 84,
            confidence: 0.8,
            alternatives: [],
            project: { value: 100, source: "user" },
          })
        : Promise.resolve(null),
    );
    render(<BpmEditor projectDir={PROJECT} />);

    const field = await screen.findByRole("spinbutton", { name: /bpm/i });
    await vi.waitFor(() => expect(field).toHaveValue(100));
    expect(screen.getByText(/set by you/i)).toBeInTheDocument();
  });

  it("explains when no beat could be found and still lets the user type one", async () => {
    invoke.mockImplementation((command: string) =>
      command === "estimate_project_bpm"
        ? Promise.reject("Could not find a steady beat in this file.")
        : Promise.resolve(null),
    );
    render(<BpmEditor projectDir={PROJECT} />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not find a steady beat",
    );
    const field = screen.getByRole("spinbutton", { name: /bpm/i });
    typeBpm(field, "70");
    expect(lastSave()).toEqual({
      projectId: "loop-1a2b3c",
      value: 70,
      source: "user",
    });
  });
});

describe("the tempo menu", () => {
  const summary = (): HTMLElement => {
    const el = document.querySelector("summary");
    if (!el) throw new Error("no summary");
    return el;
  };

  it("discards what was typed on Esc, and saves nothing", async () => {
    const field = await renderEstimated(84);
    fireEvent.click(summary());
    field.focus();
    fireEvent.change(field, { target: { value: "120" } });
    fireEvent.keyDown(field, { key: "Escape" });
    expect(summary()).toHaveFocus();
    expect(lastSave()).toBeUndefined();
    expect(field).toHaveValue(84);
    expect(summary()).toHaveTextContent("84 BPM");
  });

  it("shows an estimate that arrived while typing, once Esc discards the draft", async () => {
    let arrive: (estimate: unknown) => void = () => undefined;
    invoke.mockImplementation(
      () =>
        new Promise((resolve) => {
          arrive = resolve;
        }),
    );
    render(<BpmEditor projectDir={PROJECT} />);
    fireEvent.click(summary());
    const field = screen.getByRole("spinbutton", { name: /bpm/i });
    field.focus();
    fireEvent.change(field, { target: { value: "12" } });
    await act(async () => {
      arrive({ bpm: 84, confidence: 0.8, alternatives: [] });
    });
    // What is being typed stays as it is.
    expect(field).toHaveValue(12);

    fireEvent.keyDown(field, { key: "Escape" });

    expect(summary()).toHaveTextContent("84 BPM");
    expect(field).toHaveValue(84);
    expect(screen.getByText("estimated")).toBeInTheDocument();
    expect(lastSave()).toBeUndefined();
  });

  it("still says that a tempo was not saved once it is closed", async () => {
    const field = await renderEstimated(84);
    invoke.mockImplementation(() => Promise.reject("The disk is full."));
    fireEvent.click(summary());
    typeBpm(field, "91.5");
    await screen.findByRole("alert");
    fireEvent.pointerDown(document.body);
    expect(screen.getByText(/disk is full/)).not.toBeVisible();
    expect(summary()).toHaveTextContent("Not saved");
    invoke.mockImplementation(() => Promise.resolve(null));
    fireEvent.click(summary());
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await vi.waitFor(() => {
      expect(summary()).not.toHaveTextContent("Not saved");
    });
  });
});

describe("a failed tempo command", () => {
  beforeEach(() => {
    invoke.mockReset();
  });

  const alerted = async (): Promise<void> => {
    await screen.findByRole("alert");
    expect(
      screen.getByRole("button", { name: "Copy diagnostics" }),
    ).toBeInTheDocument();
  };
  const tryAgain = async (): Promise<void> => {
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    });
  };

  it("estimates again", async () => {
    mockEngine(84);
    invoke.mockImplementationOnce(() => Promise.reject("The engine stopped."));
    render(<BpmEditor projectDir={PROJECT} />);
    await alerted();
    await tryAgain();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("spinbutton", { name: /bpm/i })).toHaveValue(84);
  });

  it("saves the chosen tempo again", async () => {
    await renderEstimated(84);
    invoke.mockImplementationOnce(() => Promise.reject("The disk is full."));
    fireEvent.click(screen.getByRole("button", { name: "2×" }));
    await alerted();
    invoke.mockClear();
    await tryAgain();
    expect(lastSave()).toEqual({
      projectId: "loop-1a2b3c",
      value: 168,
      source: "user",
    });
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("tapTempo", () => {
  afterEach(() => vi.useRealTimers());

  it("needs two taps", () => {
    expect(tapTempo([1000])).toBeNull();
  });

  it("averages the intervals, ignoring taps before a pause", () => {
    expect(tapTempo([0, 500, 1000, 1500])).toBe(120);
    expect(tapTempo([0, 100, 5000, 5600, 6200])).toBe(100);
  });
});
