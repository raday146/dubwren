/** Moving between a project's Split and Mix screens (SPEC §5.2). */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { FakeGain } from "./prep/fakeAudio";
import { row, stubAudio, wav } from "./prep/playbackHelpers";
import Project from "./Project";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  convertFileSrc: (path: string) => `asset://${path}`,
}));
const handlers = vi.hoisted(() => new Map<string, Set<(e: unknown) => void>>());
vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string, handler: (e: unknown) => void) => {
    const all = handlers.get(name) ?? new Set();
    handlers.set(name, all.add(handler));
    return Promise.resolve(() => all.delete(handler));
  },
}));
// The section is tested with real audio (`e2e/master.audio.ts`).
vi.mock("./master/section", () => ({
  buildMasterSection: () => ({
    output: new FakeGain(),
    live: new FakeGain(),
    exact: new FakeGain(),
    latencySec: 0,
    set: () => undefined,
    show: () => undefined,
  }),
}));

const CLIPPING = {
  id: "clipping",
  measured: "master",
  status: "pass",
  values: [{ name: "overs", value: 0, unit: "count" }],
};

const DOC = {
  schemaVersion: 7,
  id: "p",
  bpm: { value: 120, source: "user", firstBeatSec: 0 },
  source: { durationSec: 10, lufsI: -11.8 },
  tracks: [
    {
      id: "drums",
      kind: "stem",
      variant: "prepped",
      trimDb: 0,
      faderDb: 0,
      pan: 0,
      hpf: { enabled: false, freqHz: 20 },
      lpf: { enabled: false, freqHz: 20_000 },
      mute: false,
      solo: false,
    },
  ],
  export: { title: "", artist: "" },
  updatedAt: "r0",
};

beforeEach(() => {
  stubAudio();
  invoke.mockReset();
  invoke.mockImplementation((command: string) => {
    if (command === "project_open") return Promise.resolve(DOC);
    if (command === "project_save") {
      return Promise.resolve({ saved: true, updatedAt: "r1" });
    }
    if (command === "prep_tracks") return Promise.resolve([row("drums")]);
    if (command === "prep_list_presets") return Promise.resolve([]);
    if (command === "project_list") return Promise.resolve([]);
    if (command === "export_name") return Promise.resolve("Loop");
    if (command === "export_songs") return Promise.resolve({ jobId: "e1" });
    if (command === "estimate_project_bpm") {
      return Promise.resolve({ bpm: 120, confidence: 1, alternatives: [] });
    }
    return Promise.resolve(null);
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const settle = (): Promise<void> =>
  act(() => new Promise<void>((done) => setTimeout(done, 20)));

const SOURCE = {
  projectDir: "/p/p",
  name: "Loop",
  sr: 44_100,
  channels: 2,
  durationSec: 10,
  lufsI: -11.8,
  truePeakDbtp: -1.2,
  warnings: [],
};

async function show(
  screenName: "Split" | "Mix" | "Master" | "Export",
): Promise<void> {
  const steps = within(screen.getByRole("navigation", { name: "Steps" }));
  fireEvent.click(
    steps.getByRole("button", { name: new RegExp(`^${screenName}`) }),
  );
  await settle();
}

it("shows the steps there are, and which one is open", async () => {
  render(
    <Project
      source={SOURCE}
      active
      onBack={() => undefined}
      onBusy={() => undefined}
    />,
  );
  await settle();
  const steps = (): (string | null)[][] =>
    within(screen.getByRole("navigation", { name: "Steps" }))
      .getAllByRole("button")
      .map((step) => [step.textContent, step.getAttribute("aria-current")]);
  expect(steps()).toEqual([
    ["1Split", "step"],
    ["2Mix", null],
    ["3Master", null],
    ["4Export", null],
  ]);
  await show("Mix");
  expect(steps()).toEqual([
    ["Split, done", null],
    ["2Mix", "step"],
    ["3Master", null],
    ["4Export", null],
  ]);
  await show("Master");
  expect(steps()).toEqual([
    ["Split, done", null],
    ["Mix, done", null],
    ["3Master", "step"],
    ["4Export", null],
  ]);
  await show("Export");
  expect(steps()).toEqual([
    ["Split, done", null],
    ["Mix, done", null],
    ["Master, done", null],
    ["4Export", "step"],
  ]);
});

it("opens Mix from Split, and Split takes over Mix's Raw/Prep choice", async () => {
  render(
    <Project
      source={SOURCE}
      active
      onBack={() => undefined}
      onBusy={() => undefined}
    />,
  );
  await settle();
  const splitRaw = (): HTMLElement =>
    within(screen.getByRole("region", { name: "Stems" })).getByRole("radio", {
      name: "Raw",
    });
  expect(splitRaw()).not.toBeChecked();
  expect(screen.queryByRole("slider", { name: "Drums fader" })).toBeNull();

  await show("Mix");
  const strip = within(screen.getByRole("group", { name: "Drums" }));
  fireEvent.click(strip.getByRole("button", { name: "More for Drums" }));
  fireEvent.click(strip.getByRole("radio", { name: "Raw" }));
  await settle();

  await show("Split");
  expect(screen.queryByRole("slider", { name: "Drums fader" })).toBeNull();
  expect(splitRaw()).toBeChecked();
});

it("saves nothing while a song is only looked at, so an older one is not migrated", async () => {
  const view = render(
    <Project
      source={SOURCE}
      active
      onBack={() => undefined}
      onBusy={() => undefined}
    />,
  );
  await settle();
  await show("Mix");
  await show("Split");
  await show("Mix");
  await show("Master");
  expect(screen.getByRole("radio", { name: /^Warm/ })).toBeChecked();
  await show("Export");
  expect(screen.getByText(/^Mastered: Warm/)).toBeVisible();
  view.unmount();
  await act(() => new Promise<void>((done) => setTimeout(done, 600)));

  expect(invoke).toHaveBeenCalledWith("project_open", expect.anything());
  expect(invoke).not.toHaveBeenCalledWith("project_save", expect.anything());
});

it("has one header: Mix puts its transport there, with the tempo", async () => {
  render(
    <Project
      source={SOURCE}
      active
      onBack={() => undefined}
      onBusy={() => undefined}
    />,
  );
  await settle();
  const header = within(screen.getByRole("banner"));
  expect(header.queryByRole("button", { name: "Play" })).toBeNull();
  await show("Mix");
  expect(header.getByRole("button", { name: "Play" })).toBeVisible();
  expect(header.getByRole("button", { name: "Stop" })).toBeDisabled();
  expect(header.getByRole("timer", { name: "Position" })).toBeVisible();
  expect(
    header.getByRole("group", { name: "Tempo", hidden: true }),
  ).toBeInTheDocument();
  await show("Split");
  expect(header.queryByRole("button", { name: "Play" })).toBeNull();
});

it("keeps the project's undo history while Mix is left and opened again", async () => {
  let disk: typeof DOC = DOC;
  const others = invoke.getMockImplementation() as (
    command: string,
    args?: { doc: typeof DOC },
  ) => Promise<unknown>;
  invoke.mockImplementation((command: string, args?: { doc: typeof DOC }) => {
    if (command === "project_open") return Promise.resolve(disk);
    if (command === "project_save" && args) {
      disk = { ...args.doc, updatedAt: "r1" };
      return Promise.resolve({ saved: true, updatedAt: "r1" });
    }
    return others(command, args);
  });
  render(
    <Project
      source={SOURCE}
      active
      onBack={() => undefined}
      onBusy={() => undefined}
    />,
  );
  await settle();
  await show("Mix");
  const mix = within(document.querySelector(".mix") as HTMLElement);
  fireEvent.click(mix.getByRole("button", { name: "Mute Drums" }));
  await vi.waitFor(() => expect(disk.tracks[0]?.mute).toBe(true), {
    timeout: 2000,
  });

  await show("Split");
  await show("Mix");
  fireEvent.keyDown(window, { key: "z", code: "KeyZ", metaKey: true });
  await vi.waitFor(() => expect(disk.tracks[0]?.mute).toBe(false), {
    timeout: 2000,
  });
});

it("has a primary button of Mix's own, whatever Split's is behind it", async () => {
  vi.stubGlobal("fetch", () =>
    Promise.resolve({ ok: true, arrayBuffer: () => Promise.resolve(wav()) }),
  );
  const [drums] = DOC.tracks;
  const loop = {
    ...drums,
    id: "loop",
    kind: "aux",
    name: "break",
    loop: { enabled: true },
    drumLoop: { guideTrackId: "drums", align: null, nudgeMs: 0 },
  };
  const others = invoke.getMockImplementation() as (
    command: string,
  ) => Promise<unknown>;
  invoke.mockImplementation((command: string) => {
    if (command === "project_open") {
      return Promise.resolve({ ...DOC, tracks: [drums, loop] });
    }
    if (command === "layer_build_loop") {
      return Promise.resolve({ loopFile: "/p/l.wav", periodSamples: 88_200 });
    }
    return others(command);
  });
  render(
    <Project
      source={SOURCE}
      active
      onBack={() => undefined}
      onBusy={() => undefined}
    />,
  );
  await settle();
  await show("Mix");
  const primary = screen
    .getAllByRole("button")
    .filter((b) => b.classList.contains("primary"));
  expect(primary.map((b) => b.textContent)).toEqual(["Set up the Hybrid Bus"]);
});

it("keeps the check, and undoes a change of Master, after a visit to Mix", async () => {
  const others = invoke.getMockImplementation() as (
    command: string,
  ) => Promise<unknown>;
  invoke.mockImplementation((command: string) =>
    command === "mix_check_id" ? Promise.resolve("other") : others(command),
  );
  render(
    <Project
      source={SOURCE}
      active
      onBack={() => undefined}
      onBusy={() => undefined}
    />,
  );
  await settle();
  await show("Master");
  fireEvent.click(screen.getByRole("radio", { name: /^Safe/ }));
  await settle();
  invoke.mockImplementation((command: string) =>
    command === "mix_check"
      ? Promise.resolve({ jobId: "c1" })
      : command === "mix_check_id"
        ? Promise.resolve("other")
        : others(command),
  );
  fireEvent.click(screen.getByRole("button", { name: "Check the song" }));
  await settle();
  // The check goes on, and arrives, while Mix is open.
  await show("Mix");
  act(() => {
    handlers.get("job://done")?.forEach((handler) => {
      handler({
        payload: { jobId: "c1", result: { renderId: "r", checks: [CLIPPING] } },
      });
    });
  });
  await show("Master");
  expect(screen.getByText("No clipping")).toBeVisible();
  fireEvent.keyDown(window, { key: "z", code: "KeyZ", metaKey: true });
  expect(screen.getByRole("radio", { name: /^Warm/ })).toBeChecked();
  expect(screen.getByText("Changed since the last check")).toBeVisible();
});

it("shows in the header that the monitor is not on Stereo, wherever Master is scrolled", async () => {
  render(
    <Project
      source={SOURCE}
      active
      onBack={() => undefined}
      onBusy={() => undefined}
    />,
  );
  await settle();
  await show("Master");
  const header = within(screen.getByRole("banner"));
  expect(header.getByText("0:10")).toBeVisible();
  expect(header.queryByText("MONITOR: MONO")).toBeNull();
  fireEvent.click(screen.getByRole("radio", { name: "Mono" }));
  expect(header.getByText("MONITOR: MONO")).toBeVisible();
  fireEvent.click(screen.getByRole("radio", { name: "Stereo" }));
});

it("goes on exporting while the song is left, is kept for it, and then shows the result", async () => {
  const onBusy = vi.fn();
  const project = (active: boolean): React.JSX.Element => (
    <Project
      source={SOURCE}
      active={active}
      onBack={() => undefined}
      onBusy={onBusy}
    />
  );
  const view = render(project(true));
  await settle();
  await show("Master");
  fireEvent.click(screen.getByRole("button", { name: "Continue to Export" }));
  await settle();
  expect(onBusy).toHaveBeenLastCalledWith(false);
  // Beside the step of the same name.
  fireEvent.click(
    within(screen.getByRole("main")).getByRole("button", { name: "Export" }),
  );
  await settle();
  expect(onBusy).toHaveBeenLastCalledWith(true);

  await show("Mix");
  view.rerender(project(false));
  const file = {
    kind: "master",
    name: "Loop.wav",
    path: "/x/Loop.wav",
    lufsI: -14,
    truePeakDbtp: -1,
  };
  const result = {
    songs: [{ projectId: "p", files: [file], error: null }],
    cancelled: false,
  };
  act(() => {
    handlers.get("job://done")?.forEach((handler) => {
      handler({ payload: { jobId: "e1", result } });
    });
  });
  // Another song may be opened before it was seen.
  expect(onBusy).toHaveBeenLastCalledWith(true);
  view.rerender(project(true));
  await show("Export");
  expect(screen.getByText("Your song is ready")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Export again" }));
  expect(onBusy).toHaveBeenLastCalledWith(false);
});
