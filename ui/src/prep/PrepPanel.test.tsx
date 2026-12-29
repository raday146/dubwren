import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PrimaryScope } from "../primary";
import PrepPanel from "./PrepPanel";
import type { PrepPlan, PrepPreset } from "./types";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: () => Promise.resolve(() => {}),
}));

const RAW: PrepPreset = {
  id: "raw",
  version: "1.0.0",
  name: "Raw Stems",
  description: "The four separated stems, unprocessed.",
  builtIn: true,
  separation: { model: "htdemucs", needs: ["drums", "bass"] },
  outputs: [
    { stem: "drums", role: "main", chain: [] },
    { stem: "bass", role: "main", chain: [] },
  ],
};

const DRUMS: PrepPreset = {
  id: "drum-replace-prep",
  version: "1.0.0",
  name: "Drum Replacement Prep",
  description: "Removes the AI drums and prepares the rest.",
  builtIn: true,
  separation: { model: "htdemucs", needs: ["drums"] },
  derive: [{ name: "no_drums", method: "minus" }],
  outputs: [
    {
      stem: "no_drums",
      role: "main",
      chain: [{ op: "highpass" }, { op: "saturate", enabled: false }],
    },
    { stem: "drums", role: "guide", chain: [] },
  ],
  params: {
    method: {
      label: "No-drums source",
      targets: [{ pointer: "/derive/0/method" }],
      kind: "enum",
      options: ["minus", "add"],
      default: "minus",
    },
    kickRoom: {
      label: "Room for kick",
      targets: [{ pointer: "/outputs/0/chain/1/gainDb" }],
      kind: "number",
      min: -6,
      max: 0,
      step: 0.5,
      unit: "dB",
      default: -2,
    },
    tape: {
      label: "Tape character",
      targets: [{ pointer: "/outputs/0/chain/1/enabled" }],
      kind: "boolean",
      default: false,
    },
  },
};

/** A run that needs the High quality model. */

const PLAN: PrepPlan = {
  separation: { action: "reuse", model: "htdemucs", stemsKey: "k" },
  derive: [{ name: "no_drums", method: "minus", cached: false }],
  outputs: [
    { stem: "no_drums", role: "main", cached: false },
    { stem: "drums", role: "guide", cached: false },
  ],
  presetHash: "ab",
  estimatedSec: 3,
};

function setup(
  presets: PrepPreset[] = [RAW, DRUMS],
  plan: PrepPlan = PLAN,
): ReturnType<typeof vi.fn> {
  invoke.mockReset();
  invoke.mockImplementation((command: string) => {
    if (command === "prep_list_presets") return Promise.resolve(presets);
    if (command === "prep_custom_failures") return Promise.resolve([]);
    if (command === "prep_plan") return Promise.resolve(plan);
    return Promise.reject(new Error(`unexpected ${command}`));
  });
  const onRun = vi.fn();
  render(<PrepPanel projectId="loop-1a2b3c" onRun={onRun} />, {
    wrapper: PrimaryScope,
  });
  return onRun;
}

function plans(): { presetId: string; quality: string; params: unknown }[] {
  return invoke.mock.calls
    .filter(([command]) => command === "prep_plan")
    .map(
      ([, args]) =>
        args as { presetId: string; quality: string; params: unknown },
    );
}

describe("PrepPanel", () => {
  beforeEach(() => {
    invoke.mockReset();
  });

  it("lists a card for every Prep Preset the core returns", async () => {
    setup([RAW, DRUMS]);
    const group = await screen.findByRole("radiogroup", {
      name: "What do you want to do with this track?",
    });
    for (const name of ["Just split it", "Replace the drums"]) {
      expect(group).toHaveTextContent(name);
    }
    expect(screen.getByRole("radio", { name: "Just split it" })).toBeChecked();
    expect(
      screen.getAllByText("Four clean stems, no processing."),
    ).toHaveLength(1);
  });

  it("shows the plan line the core's plan produces", async () => {
    setup();
    expect(await screen.findByText(/Reusing stems ✓/)).toBeInTheDocument();
    expect(plans()[0]).toEqual({
      projectId: "loop-1a2b3c",
      presetId: "raw",
      params: {},
      quality: "standard",
    });
  });

  it("shows the knobs of the chosen preset, with the no-drums source and its helper copy", async () => {
    setup();
    fireEvent.click(
      await screen.findByRole("radio", { name: "Replace the drums" }),
    );

    const source = await screen.findByRole("radiogroup", {
      name: "Music made from",
    });
    expect(source).toHaveTextContent("Original − drums");
    expect(source).toHaveTextContent("Sum of stems");
    expect(
      screen.getByRole("radio", { name: "Original − drums" }),
    ).toBeChecked();
    expect(
      screen.getByText(/Try Sum of stems if you still hear cymbals/),
    ).toBeInTheDocument();
    const slider = screen.getByRole("slider", { name: "Room for kick" });
    expect(slider).toHaveValue("-2");
    expect(screen.getByText("-2.0 dB")).toBeInTheDocument();
    expect(
      screen.getByRole("checkbox", { name: "Tape character" }),
    ).not.toBeChecked();
    expect(
      await screen.findByText(/derive Music · will process 1 stem/),
    ).toBeInTheDocument();
  });

  it("re-plans with the new values when a knob moves, and only plans", async () => {
    const onRun = setup();
    fireEvent.click(
      await screen.findByRole("radio", { name: "Replace the drums" }),
    );
    fireEvent.click(await screen.findByRole("radio", { name: "Sum of stems" }));
    fireEvent.change(screen.getByRole("slider", { name: "Room for kick" }), {
      target: { value: "-4" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "Tape character" }));

    await vi.waitFor(() =>
      expect(plans().at(-1)).toEqual({
        projectId: "loop-1a2b3c",
        presetId: "drum-replace-prep",
        params: { method: "add", kickRoom: -4, tape: true },
        quality: "standard",
      }),
    );
    const commands = invoke.mock.calls.map(([c]) => c as string);
    expect(
      commands.every((c) =>
        ["prep_list_presets", "prep_custom_failures", "prep_plan"].includes(c),
      ),
    ).toBe(true);
    expect(onRun).not.toHaveBeenCalled();
  });

  it("High quality asks for the high plan", async () => {
    setup();
    fireEvent.click(await screen.findByRole("radio", { name: "High quality" }));
    await vi.waitFor(() => expect(plans().at(-1)?.quality).toBe("high"));
  });

  it("runs with the chosen preset, every knob value and the quality", async () => {
    const onRun = setup();
    fireEvent.click(
      await screen.findByRole("radio", { name: "Replace the drums" }),
    );
    const run = await screen.findByRole("button", { name: "Prepare" }); // stems are reused
    await vi.waitFor(() => {
      expect(run).toBeEnabled();
    });
    fireEvent.click(run);
    expect(onRun).toHaveBeenCalledWith({
      presetId: "drum-replace-prep",
      params: { method: "minus", kickRoom: -2, tape: false },
      quality: "standard",
    });
  });

  it("offers Separate & Prep when the plan has to separate, and shows the plan's model", async () => {
    setup([RAW], {
      ...PLAN,
      separation: {
        action: "run",
        model: "htdemucs_ft",
        stemCount: 4,
        stemsKey: null,
      },
    });
    expect(
      await screen.findByRole("button", { name: "Separate" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Will separate \(4 stems, htdemucs_ft\)/),
    ).toBeInTheDocument();
  });

  it("says why a plan failed", async () => {
    setup();
    invoke.mockImplementation((command: string) =>
      command === "prep_list_presets"
        ? Promise.resolve([RAW])
        : Promise.reject("Knob 'warmth' cannot be set to 999."),
    );
    fireEvent.click(await screen.findByRole("radio", { name: "High quality" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "cannot be set to 999",
    );
  });

  it("drops the old plan line and disables Run when the next plan fails", async () => {
    setup();
    expect(await screen.findByText(/Reusing stems ✓/)).toBeInTheDocument();
    invoke.mockImplementation((command: string) =>
      command === "prep_list_presets"
        ? Promise.resolve([RAW])
        : Promise.reject("Knob 'warmth' cannot be set to 999."),
    );
    fireEvent.click(screen.getByRole("radio", { name: "High quality" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText(/Reusing stems ✓/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Prepare" })).toBeDisabled();
  });

  it("does not ask for a plan while a job is busy", async () => {
    invoke.mockImplementation((command: string) =>
      Promise.resolve(command === "prep_list_presets" ? [RAW] : PLAN),
    );
    render(<PrepPanel projectId="p" onRun={vi.fn()} busy />);
    await screen.findByRole("button", { name: "Prepare" });
    await new Promise((r) => setTimeout(r, 300));
    expect(plans()).toHaveLength(0);
  });

  it("does not run while a job is busy", async () => {
    invoke.mockImplementation((command: string) =>
      Promise.resolve(command === "prep_list_presets" ? [RAW] : PLAN),
    );
    render(<PrepPanel projectId="p" onRun={vi.fn()} busy />);
    expect(
      await screen.findByRole("button", { name: "Prepare" }),
    ).toBeDisabled();
  });

  /** Makes `failing` reject once, then answers as `setup` did. */
  function failOnce(failing: string): void {
    const usual = invoke.getMockImplementation();
    let failed = false;
    invoke.mockImplementation((command: string, args: unknown) => {
      if (command === failing && !failed) {
        failed = true;
        return Promise.reject("It broke.");
      }
      return usual?.(command, args);
    });
  }

  const times = (command: string): number =>
    invoke.mock.calls.filter(([c]) => c === command).length;

  /** The error's one primary action; Copy diagnostics is beside it. */
  async function tryAgain(): Promise<void> {
    expect(await screen.findByRole("alert")).toHaveTextContent("It broke.");
    expect(
      screen.getByRole("button", { name: "Copy diagnostics" }),
    ).toBeInTheDocument();
    const button = screen.getByRole("button", { name: "Try again" });
    expect(document.querySelectorAll("button.primary")).toHaveLength(1);
    expect(button).toHaveClass("primary");
    fireEvent.click(button);
  }

  it("Try again plans again after a failed plan", async () => {
    setup();
    failOnce("prep_plan");
    await tryAgain();
    expect(await screen.findByText(/Reusing stems ✓/)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(times("prep_plan")).toBe(2);
  });

  it("Try again loads the presets again after they failed to load", async () => {
    invoke.mockImplementation((command: string) =>
      Promise.resolve(command === "prep_list_presets" ? [RAW] : PLAN),
    );
    failOnce("prep_list_presets");
    render(<PrepPanel projectId="p" onRun={vi.fn()} />, {
      wrapper: PrimaryScope,
    });
    await tryAgain();
    expect(
      await screen.findByRole("radio", { name: "Just split it" }),
    ).toBeChecked();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says the Advanced values are for the next separation", async () => {
    setup();
    expect(
      await screen.findByText("Applies to the next separation."),
    ).toBeInTheDocument();
  });

  it("names the values the current stems were made with", async () => {
    setup([RAW, DRUMS], {
      ...PLAN,
      separation: {
        ...PLAN.separation,
        current: { overlap: 0.5, shifts: 2 },
      },
    });
    expect(
      await screen.findByText(
        "Applies to the next separation. Current stems: overlap 0.5, shifts 2.",
      ),
    ).toBeInTheDocument();
  });
});

describe("High quality", () => {
  const HIGH_PLAN: PrepPlan = {
    ...PLAN,
    separation: { action: "run", model: "htdemucs_ft", stemsKey: null },
  };
  it("separates at once: the model is inside the app, so nothing is asked", async () => {
    const onRun = setup([RAW], HIGH_PLAN);
    const button = await screen.findByRole("button", { name: "Separate" });
    await vi.waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    expect(onRun).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});
