import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PrepTrack, TrackFile } from "../prep/types";
import ExportStems from "./ExportStems";
import { previewName, templateProblem } from "./naming";

const invoke = vi.hoisted(() => vi.fn());
const handlers = vi.hoisted(
  () => new Map<string, (e: { payload: unknown }) => void>(),
);
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string, handler: (e: { payload: unknown }) => void) => {
    handlers.set(name, handler);
    return Promise.resolve(() => handlers.delete(name));
  },
}));

function file(name: string): TrackFile {
  return {
    name,
    wav: `/p/${name}.wav`,
    channels: 2,
    frames: 441_000,
    sampleRate: 44_100,
    peaks: [],
  };
}

function track(
  stem: string,
  role: "main" | "guide",
  prepped = true,
): PrepTrack {
  return {
    id: role === "main" ? stem : `${stem}.${role}`,
    name: stem,
    role,
    label: role === "guide" ? "guide" : null,
    muted: role === "guide",
    variant: "prepped",
    raw: file(stem),
    prepped: prepped ? file(`${stem}.prepped`) : null,
    lufsI: { raw: null, prepped: null },
  };
}

const TRACKS = [track("no_drums", "main"), track("drums", "guide")];

async function emit(name: string, payload: unknown): Promise<void> {
  await vi.waitFor(() => {
    expect(handlers.has(name)).toBe(true);
  });
  await act(async () => {
    handlers.get(name)?.({ payload });
  });
}

function open(
  tracks: PrepTrack[] = TRACKS,
  linkedGainDb: number | null = -0.8,
): void {
  render(
    <ExportStems
      projectId="night-1a2b3c"
      tracks={tracks}
      presetId="drum-replace-prep"
      linkedGainDb={linkedGainDb}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Export stems" }));
}

/** What Esc does to a modal dialog: the webview sends it `cancel`. */
async function pressEscape(): Promise<void> {
  await act(async () => {
    fireEvent(
      screen.getByRole("dialog"),
      new Event("cancel", { cancelable: true }),
    );
  });
}

function settingsSent(): unknown {
  const call = invoke.mock.calls.find(([c]) => c === "export_stems");
  return (call?.[1] as { settings: unknown }).settings;
}

describe("naming", () => {
  it("accepts the default template and previews the file name", () => {
    expect(templateProblem("{project}_{stem}_{preset}.wav")).toBeNull();
    expect(
      previewName("{project}_{stem}_{preset}.wav", {
        project: "NightDrive",
        stem: "no_drums",
        preset: "drum-replace",
      }),
    ).toBe("NightDrive_no_drums_drum-replace.wav");
  });

  it.each([
    ["{project}_{preset}.wav"],
    ["{stem}_{take}.wav"],
    ["a/{stem}.wav"],
    ["{stem"],
  ])("refuses %s", (template) => {
    expect(templateProblem(template)).not.toBeNull();
  });

  it("adds .wav to a template without it", () => {
    expect(
      previewName("{stem}", { project: "p", stem: "s", preset: "x" }),
    ).toBe("s.wav");
  });
});

describe("ExportStems", () => {
  beforeEach(() => {
    handlers.clear();
    invoke.mockReset();
    invoke.mockImplementation((command: string) =>
      Promise.resolve(
        command === "export_stems" ? { jobId: "sep-9" } : undefined,
      ),
    );
  });

  it("offers nothing until stems are prepped", () => {
    render(
      <ExportStems
        projectId="p"
        tracks={[track("drums", "main", false)]}
        presetId="raw"
        linkedGainDb={null}
      />,
    );
    expect(screen.queryByRole("button", { name: "Export stems" })).toBeNull();
  });

  it("starts with the main outputs ticked, 24-bit and the source rate", () => {
    open();
    expect(
      screen.getByRole("checkbox", { name: /^Music \(main\)$/ }),
    ).toBeChecked();
    expect(
      screen.getByRole("checkbox", { name: /Old drums \(guide\)/ }),
    ).not.toBeChecked();
    expect(
      screen.getByRole("checkbox", { name: /Include raw stems/ }),
    ).not.toBeChecked();
    expect(screen.getByRole("radio", { name: "WAV 24-bit" })).toBeChecked();
    expect(
      screen.getByRole("radio", { name: "Source (44.1 kHz)" }),
    ).toBeChecked();
    expect(
      screen.getByDisplayValue("{project}_{stem}_{preset}.wav"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/→ night-1a2b3c_no_drums_drum-replace-prep.wav/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Linked gain applied: -0.8 dB/),
    ).toBeInTheDocument();
  });

  it("sends the chosen settings to export_stems", () => {
    open();
    fireEvent.click(
      screen.getByRole("checkbox", { name: /Old drums \(guide\)/ }),
    );
    fireEvent.click(
      screen.getByRole("checkbox", { name: /Include raw stems/ }),
    );
    fireEvent.click(screen.getByRole("radio", { name: "WAV 32-bit float" }));
    fireEvent.click(screen.getByRole("radio", { name: "48 kHz" }));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "{stem}-{preset}.wav" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    expect(invoke).toHaveBeenCalledWith("export_stems", {
      projectId: "night-1a2b3c",
      settings: {
        outputs: ["no_drums", "drums.guide"],
        includeRaw: true,
        format: "float32",
        sampleRate: 48000,
        template: "{stem}-{preset}.wav",
      },
    });
  });

  it("will not export nothing, or with a template the engine would refuse", () => {
    open();
    fireEvent.click(screen.getByRole("checkbox", { name: /^Music \(main\)$/ }));
    expect(screen.getByRole("button", { name: "Export" })).toBeDisabled();
    fireEvent.click(
      screen.getByRole("checkbox", { name: /Include raw stems/ }),
    );
    expect(screen.getByRole("button", { name: "Export" })).toBeEnabled();
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "x.wav" },
    });
    expect(screen.getByRole("alert")).toHaveTextContent("needs {stem}");
    expect(screen.getByRole("button", { name: "Export" })).toBeDisabled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("shows progress, then the result with Show in Finder for the export folder", async () => {
    open();
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await vi.waitFor(() => {
      expect(settingsSent()).toBeDefined();
    });
    await emit("job://progress", { jobId: "sep-9", kind: "export", pct: 50 });
    expect(screen.getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "50",
    );
    await emit("job://done", {
      jobId: "sep-9",
      result: {
        files: ["/a.wav"],
        manifest: "/m.json",
        dir: "/p/renders/exports/stems/take1",
      },
    });
    expect(screen.getByText(/Exported 1 files/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show in Finder" }));
    expect(invoke).toHaveBeenCalledWith("export_show_in_finder", {
      projectId: "night-1a2b3c",
      dir: "/p/renders/exports/stems/take1",
    });
  });

  async function startExport(): Promise<void> {
    open();
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await vi.waitFor(() => {
      expect(settingsSent()).toBeDefined();
    });
  }

  it("cancels the running export, then offers the form again", async () => {
    await startExport();
    fireEvent.click(screen.getByRole("button", { name: "Cancel export" }));
    expect(invoke).toHaveBeenCalledWith("job_cancel", { jobId: "sep-9" });
    expect(screen.getByRole("button", { name: "Cancelling…" })).toBeDisabled();
    await emit("job://error", {
      jobId: "sep-9",
      code: "E_JOB_CANCELLED",
      message: "Export cancelled.",
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.getByRole("button", { name: "Export" })).toBeEnabled();
  });

  it("reports a failed export and lets the user try again", async () => {
    open();
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await emit("job://error", {
      jobId: "sep-9",
      message: "foo.wav is missing",
    });
    expect(screen.getByRole("alert")).toHaveTextContent("foo.wav is missing");
    expect(screen.getByRole("button", { name: "Export" })).toBeEnabled();
  });

  const failure = { jobId: "sep-9", message: "The disk is full." };
  const exports = (): unknown[] =>
    invoke.mock.calls.filter(([command]) => command === "export_stems");

  it("offers the failed export again in the dialog, as its one primary action", async () => {
    await startExport();
    await emit("job://error", failure);
    const retry = screen.getByRole("button", { name: "Try again" });
    expect(retry).toHaveClass("primary");
    expect(screen.getByRole("button", { name: "Export" })).not.toHaveClass(
      "primary",
    );
    expect(
      screen.getByRole("button", { name: "Copy diagnostics" }),
    ).toBeInTheDocument();
    fireEvent.click(retry);
    expect(exports()).toHaveLength(2);
    expect(exports()[1]).toEqual(exports()[0]);
    expect(screen.getByRole("progressbar")).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toContainElement(
      document.activeElement as HTMLElement,
    );
  });

  it("offers an export that failed behind the closed dialog again", async () => {
    await startExport();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await emit("job://error", failure);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Export failed: The disk is full.",
    );
    expect(
      screen.getByRole("button", { name: "Copy diagnostics" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(exports()).toHaveLength(2);
    expect(exports()[1]).toEqual(exports()[0]);
  });

  it("ignores events of other jobs", async () => {
    open();
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await vi.waitFor(() => {
      expect(invoke).toHaveBeenCalled();
    });
    await act(async () => {
      await Promise.resolve();
    });
    await emit("job://done", {
      jobId: "sep-1",
      result: { files: [], manifest: "", dir: "/x" },
    });
    expect(screen.queryByText(/Exported/)).toBeNull();
  });

  it("ignores another job's events that arrive before its job id is known", async () => {
    let reply = (): void => undefined;
    invoke.mockImplementation(
      () =>
        new Promise((resolve) => {
          reply = () => resolve({ jobId: "sep-9" });
        }),
    );
    open();
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await emit("job://error", { jobId: "sep-1", message: "prep failed" });
    await act(async () => {
      reply();
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("progressbar")).toBeInTheDocument();
  });

  it("opens as a modal dialog, with the focus inside it", () => {
    const modal = vi.spyOn(HTMLDialogElement.prototype, "showModal");
    open();
    expect(modal).toHaveBeenCalled();
    expect(
      screen.getByRole("dialog", { name: "Export stems" }),
    ).toContainElement(document.activeElement as HTMLElement);
    expect(
      screen.getByRole("checkbox", { name: /^Music \(main\)$/ }),
    ).toHaveFocus();
    modal.mockRestore();
  });

  it("keeps Tab inside, wrapping at both ends", () => {
    open();
    const first = screen.getByRole("checkbox", { name: /^Music \(main\)$/ });
    const last = screen.getByRole("button", { name: "Export" });
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(last).toHaveFocus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(first).toHaveFocus();
  });

  it.each(["Esc", "Cancel"])(
    "closes on %s and returns the focus to Export stems",
    async (how) => {
      open();
      if (how === "Esc") await pressEscape();
      else fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(
        screen.getByRole("button", { name: "Export stems" }),
      ).toHaveFocus();
    },
  );

  it.each(["Esc", "Close"])(
    "lets a running export go on after %s, and shows it when reopened",
    async (how) => {
      open();
      fireEvent.click(screen.getByRole("radio", { name: "48 kHz" }));
      fireEvent.click(screen.getByRole("button", { name: "Export" }));
      expect(screen.getByRole("dialog")).toContainElement(
        document.activeElement as HTMLElement,
      );
      expect(screen.getByText(/keeps running if you close/)).toBeVisible();
      if (how === "Esc") await pressEscape();
      else fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(screen.queryByRole("dialog")).toBeNull();
      await emit("job://progress", {
        jobId: "sep-9",
        kind: "export",
        pct: 70,
      });
      expect(screen.getByText("Exporting… 70%")).toBeVisible();
      // Not a live region: it would be read out at every percent.
      expect(screen.queryByRole("status")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Export stems" }));
      expect(screen.getByRole("progressbar")).toHaveAttribute(
        "aria-valuenow",
        "70",
      );
      // The form is that of the running export, not the defaults.
      expect(screen.getByRole("radio", { name: "48 kHz" })).toBeChecked();
    },
  );

  it("starts afresh once a finished export has been seen and closed", async () => {
    await startExport();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await emit("job://done", {
      jobId: "sep-9",
      result: { files: ["/a.wav"], manifest: "/m.json", dir: "/x" },
    });
    expect(screen.getByRole("status")).toHaveTextContent("Export finished.");
    fireEvent.click(screen.getByRole("button", { name: "Export stems" }));
    expect(screen.getByText(/Exported 1 files/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Export stems" }));
    expect(screen.queryByText(/Exported/)).toBeNull();
    expect(screen.getByRole("button", { name: "Export" })).toBeEnabled();
  });

  it.each([
    ["the same stems", TRACKS, ["Music (main)"]],
    ["other stems", [track("vocals", "main")], ["Vocals (main)"]],
  ])(
    "has outputs ticked again after being reopened with none, when %s arrive",
    async (_, later, ticked) => {
      const view = (tracks: PrepTrack[]): React.JSX.Element => (
        <ExportStems
          projectId="night-1a2b3c"
          tracks={tracks}
          presetId="drum-replace-prep"
          linkedGainDb={null}
        />
      );
      const { rerender } = render(view(TRACKS));
      fireEvent.click(screen.getByRole("button", { name: "Export stems" }));
      fireEvent.click(screen.getByRole("button", { name: "Export" }));
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      rerender(view([])); // A new run: no stems yet.
      fireEvent.click(screen.getByRole("button", { name: "Export stems" }));
      rerender(view(later));
      await emit("job://error", { jobId: "sep-9", message: "disk full" });
      for (const name of ticked) {
        expect(screen.getByRole("checkbox", { name })).toBeChecked();
      }
      expect(screen.getByRole("button", { name: "Export" })).toBeEnabled();
    },
  );

  it("closes on a close the webview did by itself", () => {
    open();
    fireEvent(screen.getByRole("dialog"), new Event("close"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
