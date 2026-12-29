import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import PrepPanel from "./PrepPanel";
import type { PrepPlan, PrepPreset } from "./types";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const HP = "/outputs/0/chain/0/freqHz";

const DRUMS: PrepPreset = {
  id: "drum-replace-prep",
  version: "1.1.0",
  name: "Drum Replacement Prep",
  description: "Removes the AI drums and prepares the rest.",
  builtIn: true,
  separation: { model: "htdemucs", needs: ["drums"] },
  derive: [{ name: "no_drums", method: "minus" }],
  outputs: [
    {
      stem: "no_drums",
      role: "main",
      chain: [
        { op: "highpass", freqHz: 30, slope: 24 },
        { op: "peq", freqHz: 70, q: 1, gainDb: -2, channels: "both" },
        { op: "saturate", driveDb: 1.5, mixPct: 20, enabled: false },
      ],
    },
    { stem: "drums", role: "guide", chain: [] },
  ],
  params: {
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
  },
};

const MINE: PrepPreset = {
  ...DRUMS,
  id: "custom-mine",
  version: "1.0.0",
  name: "Mine",
  builtIn: false,
  basedOn: { id: "drum-replace-prep", version: "1.0.0" },
};

const RAW: PrepPreset = {
  ...DRUMS,
  id: "raw",
  name: "Raw Stems",
  outputs: [{ stem: "drums", role: "main", chain: [] }],
  params: {},
};

const PLAN: PrepPlan = {
  separation: { action: "reuse", model: "htdemucs", stemsKey: "k" },
  derive: [{ name: "no_drums", method: "minus", cached: false }],
  outputs: [{ stem: "no_drums", role: "main", cached: false }],
  presetHash: "ab",
  estimatedSec: 3,
};

interface Rig {
  onRun: ReturnType<typeof vi.fn>;
  calls: (command: string) => Record<string, unknown>[];
}

function setup(
  presets: PrepPreset[],
  failures: { file: string; path: string; reason: string }[] = [],
): Rig {
  invoke.mockReset();
  let list = presets;
  invoke.mockImplementation(
    (command: string, args?: Record<string, unknown>) => {
      switch (command) {
        case "prep_list_presets":
          return Promise.resolve(list);
        case "prep_custom_failures":
          return Promise.resolve(failures);
        case "prep_plan":
          return Promise.resolve(PLAN);
        case "prep_save_custom": {
          const saved: PrepPreset = {
            ...DRUMS,
            id: "custom-saved",
            name: String(args?.name),
            version: args?.overwrite ? "1.0.1" : "1.0.0",
            builtIn: false,
            basedOn: { id: "drum-replace-prep", version: "1.1.0" },
          };
          list = [...list.filter((p) => p.id !== saved.id), saved];
          return Promise.resolve(saved);
        }
        case "prep_rename_custom":
          list = list.map((p) =>
            p.id === args?.id ? { ...p, name: String(args?.name) } : p,
          );
          return Promise.resolve(null);
        case "prep_delete_custom":
          list = list.filter((p) => p.id !== args?.id);
          return Promise.resolve(null);
        case "prep_reveal_custom":
          return Promise.resolve(null);
        default:
          return Promise.reject(new Error(`unexpected ${command}`));
      }
    },
  );
  const onRun = vi.fn();
  render(<PrepPanel projectId="loop" onRun={onRun} />);
  return {
    onRun,
    calls: (command) =>
      invoke.mock.calls
        .filter(([c]) => c === command)
        .map(([, a]) => (a ?? {}) as Record<string, unknown>),
  };
}

async function openSteps(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByText("All step settings"));
  return screen.getByRole("group", { name: "All step settings" });
}

async function saveAs(name: string): Promise<void> {
  fireEvent.click(
    await screen.findByRole("button", { name: /Save as Custom/ }),
  );
  fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
    target: { value: name },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
}

describe("a Prep Preset without steps", () => {
  it("has no step settings or Save as Custom, until one with steps is selected", async () => {
    setup([RAW, DRUMS]);
    const save = { name: /Save as Custom/ };
    expect(
      await screen.findByRole("radio", { name: "Just split it" }),
    ).toBeChecked();
    expect(screen.queryByText("All step settings")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", save)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "Replace the drums" }));
    expect(screen.getByText("All step settings")).toBeInTheDocument();
    expect(screen.getByRole("button", save)).toBeInTheDocument();
  });
});

describe("All step settings", () => {
  beforeEach(() => {
    invoke.mockReset();
  });

  it("shows every step with sliders limited to the schema ranges, switches and segmented controls", async () => {
    setup([DRUMS]);
    const panel = await openSteps();

    expect(within(panel).getByText("Music")).toBeInTheDocument();
    const freq = within(panel).getByRole("slider", {
      name: "High-pass Frequency",
    });
    expect(freq).toHaveAttribute("min", "20");
    expect(freq).toHaveAttribute("max", "1000");
    expect(freq).toHaveValue("30");
    const q = within(panel).getByRole("slider", { name: "Peak EQ Q" });
    expect(q).toHaveAttribute("min", "0.3");
    expect(q).toHaveAttribute("max", "4");
    const gain = within(panel).getByRole("slider", { name: "Peak EQ Gain" });
    expect(gain).toHaveAttribute("min", "-6");
    expect(gain).toHaveValue("-2");

    const slope = within(panel).getByRole("radiogroup", {
      name: "High-pass Slope",
    });
    expect(within(slope).getByRole("radio", { name: "24" })).toBeChecked();
    expect(within(slope).getByRole("radio", { name: "12" })).not.toBeChecked();
    expect(
      within(panel).getByRole("radiogroup", { name: "Peak EQ Channels" }),
    ).toHaveTextContent("both");

    expect(
      within(panel).getByRole("switch", { name: "High-pass on" }),
    ).toBeChecked();
    expect(
      within(panel).getByRole("switch", { name: "Saturation on" }),
    ).not.toBeChecked();
    // an output with no steps (the drums guide) has nothing to show
    expect(within(panel).queryByText("Old drums")).not.toBeInTheDocument();
  });

  it("follows a knob that drives the same field", async () => {
    setup([DRUMS]);
    const panel = await openSteps();
    fireEvent.change(
      await screen.findByRole("slider", { name: "Room for kick" }),
      {
        target: { value: "-4" },
      },
    );
    expect(
      within(panel).getByRole("slider", { name: "Peak EQ Gain" }),
    ).toHaveValue("-4");
  });

  it("a knob move drops a step edit of the field it drives, so the knob wins", async () => {
    const rig = setup([DRUMS]);
    const panel = await openSteps();
    fireEvent.change(
      within(panel).getByRole("slider", { name: "Peak EQ Gain" }),
      {
        target: { value: "-5" },
      },
    );
    fireEvent.change(screen.getByRole("slider", { name: "Room for kick" }), {
      target: { value: "-3" },
    });
    await saveAs("X");
    await waitFor(() => expect(rig.calls("prep_save_custom")).toHaveLength(1));
    expect(rig.calls("prep_save_custom")[0]?.values).toEqual({
      params: { kickRoom: -3 },
      steps: {},
    });
  });

  it("Prep waits for the step edits to be saved, and says so", async () => {
    const rig = setup([DRUMS]);
    const panel = await openSteps();
    const prep = await screen.findByRole("button", { name: "Prepare" });
    await waitFor(() => expect(prep).toBeEnabled());

    fireEvent.change(
      within(panel).getByRole("slider", { name: "High-pass Frequency" }),
      {
        target: { value: "40" },
      },
    );
    expect(prep).toBeDisabled();
    expect(
      screen.getByText(/save as a custom preset to use them/),
    ).toBeInTheDocument();
    expect(rig.onRun).not.toHaveBeenCalled();
  });
});

describe("Save as Custom Prep Preset", () => {
  it("sends the knob values and only the changed steps, then selects the new card", async () => {
    const rig = setup([DRUMS]);
    const panel = await openSteps();
    fireEvent.change(
      within(panel).getByRole("slider", { name: "High-pass Frequency" }),
      {
        target: { value: "40" },
      },
    );
    fireEvent.click(within(panel).getByRole("radio", { name: "12" }));
    fireEvent.click(
      within(panel).getByRole("switch", { name: "Saturation on" }),
    );
    await saveAs("  Tight  ");

    await waitFor(() => expect(rig.calls("prep_save_custom")).toHaveLength(1));
    expect(rig.calls("prep_save_custom")[0]).toEqual({
      basePresetId: "drum-replace-prep",
      name: "Tight",
      values: {
        params: { kickRoom: -2 },
        steps: {
          [HP]: 40,
          "/outputs/0/chain/0/slope": 12,
          "/outputs/0/chain/2/enabled": true,
        },
      },
      overwrite: false,
    });
    expect(await screen.findByRole("radio", { name: "Tight" })).toBeChecked();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Prepare" })).toBeEnabled(),
    );
  });

  it("asks before saving over an existing name, then saves with overwrite", async () => {
    const rig = setup([DRUMS, MINE]);
    await saveAs("mine");

    expect(await screen.findByText(/already exists/)).toBeInTheDocument();
    expect(rig.calls("prep_save_custom")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Replace" }));

    await waitFor(() => expect(rig.calls("prep_save_custom")).toHaveLength(1));
    expect(rig.calls("prep_save_custom")[0]).toMatchObject({
      name: "mine",
      overwrite: true,
    });
  });

  it("keeps the name and shows the engine's message when saving fails", async () => {
    const rig = setup([DRUMS]);
    invoke.mockImplementation((command: string) =>
      command === "prep_save_custom"
        ? Promise.reject(
            "/outputs/0/chain/0/freqHz: Input should be at most 1000",
          )
        : Promise.resolve(
            command === "prep_plan"
              ? PLAN
              : command === "prep_custom_failures"
                ? []
                : [DRUMS],
          ),
    );
    await saveAs("Bad");
    expect(await screen.findByRole("alert")).toHaveTextContent("at most 1000");
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Bad");
    expect(rig.calls("prep_save_custom")).toHaveLength(1);
    expect(
      screen.getByRole("button", { name: "Copy diagnostics" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(rig.calls("prep_save_custom")).toHaveLength(2));
    expect(rig.calls("prep_save_custom")[1]).toEqual(
      rig.calls("prep_save_custom")[0],
    );
  });
});

describe("Custom card", () => {
  it("is a card beside the built-ins and says what it is based on", async () => {
    setup([DRUMS, MINE]);
    expect(
      await screen.findByRole("radio", { name: "Mine" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Based on Replace the drums 1.0.0 · newer version available",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Rename Replace the drums" }),
    ).not.toBeInTheDocument();
  });

  it("renames from the card", async () => {
    const rig = setup([DRUMS, MINE]);
    fireEvent.click(await screen.findByRole("button", { name: "Rename Mine" }));
    fireEvent.change(screen.getByRole("textbox", { name: "New name" }), {
      target: { value: "Better" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Rename" }));

    await waitFor(() =>
      expect(rig.calls("prep_rename_custom")).toEqual([
        { id: "custom-mine", name: "Better" },
      ]),
    );
    expect(
      await screen.findByRole("radio", { name: "Better" }),
    ).toBeInTheDocument();
  });

  it("deletes from the card after a confirmation that keeps prepped files", async () => {
    const rig = setup([DRUMS, MINE]);
    fireEvent.click(await screen.findByRole("radio", { name: "Mine" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete Mine" }));
    expect(
      screen.getByText(/prepped files in your projects are kept/i),
    ).toBeInTheDocument();
    expect(rig.calls("prep_delete_custom")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));

    await waitFor(() =>
      expect(rig.calls("prep_delete_custom")).toEqual([{ id: "custom-mine" }]),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("radio", { name: "Mine" }),
      ).not.toBeInTheDocument(),
    );
    expect(
      screen.getByRole("radio", { name: "Replace the drums" }),
    ).toBeChecked();
  });
});

describe("a failed card action", () => {
  /** Presses the card's `item`, on a core that refuses `command` once. */
  async function refused(command: string, item: string): Promise<Rig> {
    const rig = setup([DRUMS, MINE]);
    const usual = invoke.getMockImplementation();
    let refusals = 1;
    invoke.mockImplementation((name: string, args?: Record<string, unknown>) =>
      name === command && refusals-- > 0
        ? Promise.reject("The presets folder is read-only.")
        : usual?.(name, args),
    );
    fireEvent.click(await screen.findByRole("button", { name: item }));
    return rig;
  }

  it.each([
    ["prep_rename_custom", "Rename Mine", "Rename"],
    ["prep_delete_custom", "Delete Mine", "Delete"],
  ])(
    "%s is offered again, with Copy diagnostics",
    async (command, item, go) => {
      const rig = await refused(command, item);
      fireEvent.click(screen.getByRole("button", { name: go }));
      expect(await screen.findByRole("alert")).toHaveTextContent("read-only");
      expect(
        screen.getByRole("button", { name: "Copy diagnostics" }),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(rig.calls(command)).toHaveLength(2));
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    },
  );

  it("goes away when the action is given up", async () => {
    await refused("prep_delete_custom", "Delete Mine");
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("Couldn't load", () => {
  it("lists a rejected file with its reason and reveals it in Finder", async () => {
    const rig = setup(
      [DRUMS],
      [
        {
          file: "custom-edited.json",
          path: "/p/custom-edited.json",
          reason: "/outputs/0/chain: steps cannot be added or removed",
        },
      ],
    );
    const list = await screen.findByRole("region", { name: "Couldn't load" });
    expect(list).toHaveTextContent("custom-edited.json");
    expect(list).toHaveTextContent(
      "Couldn't load: /outputs/0/chain: steps cannot be added or removed",
    );
    fireEvent.click(
      within(list).getByRole("button", { name: "Reveal in Finder" }),
    );
    await waitFor(() =>
      expect(rig.calls("prep_reveal_custom")).toEqual([
        { file: "custom-edited.json" },
      ]),
    );
  });

  it("shows nothing when every file loaded", async () => {
    setup([DRUMS]);
    await screen.findByRole("radio", { name: "Replace the drums" });
    expect(
      screen.queryByRole("region", { name: "Couldn't load" }),
    ).not.toBeInTheDocument();
  });
});
