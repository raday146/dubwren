/** The Master screen (SPEC §5.3, §5.5) over fake Web Audio and a fake core. */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type {
  ProjectDocument,
  Track,
  MasterChain,
  MasterSettings,
} from "../../../contracts/src/project";
import { DocumentStore } from "../documentStore";
import { getMonitor, resetMonitor } from "../mix/monitorPreference";
import { FakeGain } from "../prep/fakeAudio";
import { file, row, stubAudio } from "../prep/playbackHelpers";
import type { Check } from "./checks";
import Master from "./Master";
import { MASTER_PRESETS, NEVER_MASTERED, pick } from "./presets";
import { resetShape } from "./Shape";
import { useMixCheck } from "./useMixCheck";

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
vi.mock("./section", () => ({
  buildMasterSection: () => ({
    output: new FakeGain(),
    live: new FakeGain(),
    exact: new FakeGain(),
    latencySec: 0,
    set: vi.fn(),
    show: vi.fn(),
  }),
}));

const SONG_SEC = 120;
let store: DocumentStore;
let saves: ProjectDocument[];
/** What the core says the song's render would be called. */
let renderId: string;
const openMix = vi.fn();
const goOn = vi.fn();

const track = (id: string, patch: Partial<Track> = {}): Track => ({
  id,
  kind: "stem",
  name: id,
  file: `stems/${id}.wav`,
  variant: "raw",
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
});

/** Warm as it was first released: tube, with wobble and movement. */
const OLD_WARM: MasterChain = {
  ...(MASTER_PRESETS.warm[0]?.settings as MasterSettings),
  presetId: "warm",
  presetVersion: "1.0.0",
  loudnessTarget: -14,
};

function song(patch: Partial<ProjectDocument> = {}): void {
  let disk = {
    schemaVersion: 7,
    id: "p",
    source: { durationSec: SONG_SEC },
    bpm: { value: 120, source: "user", firstBeatSec: 0 },
    tracks: [track("drums"), track("bass")],
    hybridBus: null,
    master: null,
    updatedAt: "r0",
    ...patch,
  } as ProjectDocument;
  let revision = 0;
  saves = [];
  store = new DocumentStore("p", {
    open: () => Promise.resolve(disk),
    save: (doc) => {
      saves.push(doc);
      const updatedAt = `r${String(++revision)}`;
      disk = { ...doc, updatedAt };
      return Promise.resolve({ saved: true, updatedAt });
    },
  });
}

beforeEach(() => {
  stubAudio();
  resetMonitor();
  resetShape();
  events.clear();
  openMix.mockReset();
  goOn.mockReset();
  renderId = "same";
  song();
  invoke.mockReset();
  invoke.mockImplementation((command: string) => {
    if (command === "prep_tracks") {
      return Promise.resolve(
        ["drums", "bass"].map((id) => ({
          ...row(id),
          raw: { ...file(id), frames: SONG_SEC * 44_100 },
        })),
      );
    }
    if (command === "render_preview") return Promise.resolve({ jobId: "p1" });
    if (command === "mix_check") return Promise.resolve({ jobId: "c1" });
    if (command === "mix_check_id") return Promise.resolve(renderId);
    if (command === "job_cancel") return Promise.resolve();
    return Promise.reject(new Error(command));
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const wait = (ms = 20): Promise<void> =>
  act(() => new Promise<void>((done) => setTimeout(done, ms)));
const emit = (name: string, payload: object): Promise<void> =>
  act(async () => {
    events.get(name)?.forEach((handler) => {
      handler({ payload });
    });
  });

function Song(): React.JSX.Element {
  const check = useMixCheck("p", store);
  return (
    <Master
      projectId="p"
      coreWrites={0}
      store={store}
      waveform={{ ...file("source"), frames: SONG_SEC * 44_100 }}
      check={check}
      onOpenMix={openMix}
      onContinue={goOn}
    />
  );
}

async function mounted() {
  const view = render(<Song />);
  await screen.findByRole("radiogroup", { name: "Sound" });
  await wait();
  return view;
}

const now = () => store.snapshot().doc?.master;
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const slider = (name: string) => screen.getByRole("slider", { name });
const radio = (name: string | RegExp) => screen.getByRole("radio", { name });
const press = async (el: HTMLElement): Promise<void> => {
  await act(async () => {
    fireEvent.click(el);
    await Promise.resolve();
  });
};
const undo = (): void => {
  fireEvent.keyDown(window, { key: "z", code: "KeyZ", metaKey: true });
};
const value = (name: string) => slider(name).getAttribute("aria-valuetext");

it("shows a song that was never mastered as Warm at −14, and writes nothing", async () => {
  const view = await mounted();
  expect(radio(/^Warm/)).toBeChecked();
  expect(radio("−14 LUFS")).toBeChecked();
  expect(["Warmth", "Wobble", "Width", "Movement"].map(value)).toEqual([
    "2.0 dB",
    "Off",
    "112%",
    "Off",
  ]);
  expect(screen.queryByText("Changed")).toBeNull();
  view.unmount();
  await wait(600);
  expect(saves).toEqual([]);
});

it("picks a sound in one undo step, and keeps the loudness", async () => {
  await mounted();
  await press(radio("−16 LUFS"));
  await press(radio(/^Vintage/));
  expect(now()).toEqual(pick("vintage", -16));
  undo();
  expect(now()).toEqual({ ...NEVER_MASTERED, loudnessTarget: -16 });
  undo();
  expect(now()).toBeNull();
});

it("says Changed on the sound that was changed, and Reset takes it back", async () => {
  await mounted();
  fireEvent.keyDown(slider("Warmth"), { key: "ArrowUp" });
  await wait();
  expect(now()?.saturation.driveDb).toBe(2.5);
  const card = screen.getByRole("group", { name: "Warm" });
  expect(within(card).getByText("Changed")).toBeVisible();
  await press(within(card).getByRole("button", { name: "Reset Warm" }));
  expect(now()).toEqual(NEVER_MASTERED);
  expect(screen.queryByText("Changed")).toBeNull();
  undo();
  expect(now()?.saturation.driveDb).toBe(2.5);
});

it("keeps an earlier sound until Reset, which takes the new one", async () => {
  song({ master: OLD_WARM });
  await mounted();
  const card = screen.getByRole("group", { name: "Warm" });
  expect(screen.queryByText("Changed")).toBeNull();
  expect(within(card).getByText("Earlier version")).toBeVisible();
  await press(within(card).getByRole("button", { name: "Reset Warm" }));
  expect(now()).toEqual(pick("warm", -14));
  expect(screen.queryByText("Earlier version")).toBeNull();
  undo();
  expect(now()).toEqual(OLD_WARM);
});

it("turns the high shelf down with Top end, which says Off at zero", async () => {
  await mounted();
  await press(radio(/^Safe/));
  expect(value("Top end")).toBe("Off");
  fireEvent.keyDown(slider("Top end"), { key: "Home" });
  await wait();
  expect(now()?.shelves).toEqual({
    lowDb: 0,
    lowHz: 200,
    highDb: -9,
    highHz: 5000,
  });
  fireEvent.keyDown(slider("Top end"), { key: "End" });
  await wait();
  expect(value("Top end")).toBe("Off");
  expect(screen.queryByText("Changed")).toBeNull();
});

it("turns wow and flutter off with Wobble at zero, and on again with its flutter", async () => {
  song({ master: OLD_WARM });
  await mounted();
  fireEvent.keyDown(slider("Wobble"), { key: "Home" });
  await wait();
  expect(now()?.wowFlutter).toMatchObject({
    enabled: false,
    wowCents: 0,
    flutterCents: 0.5,
  });
  expect(value("Wobble")).toBe("Off");
  undo();
  await wait();
  expect(now()).toEqual(OLD_WARM);
  expect(value("Wobble")).toBe("2 cents");

  await press(radio(/^Safe/));
  expect([value("Wobble"), value("Movement")]).toEqual(["Off", "Off"]);
  fireEvent.keyDown(slider("Wobble"), { key: "ArrowUp" });
  fireEvent.keyDown(slider("Movement"), { key: "ArrowUp" });
  await wait();
  expect(now()).toMatchObject({
    wowFlutter: { enabled: true, wowCents: 0.5, flutterCents: 0.5 },
    gainDrift: { enabled: true, depthDb: 0.05 },
  });
  undo();
  undo();
  expect(now()).toEqual(pick("safe", -14));
});

it("keeps the stored depth when a slider that is off is moved down", async () => {
  const warm = OLD_WARM;
  const off = {
    ...warm,
    wowFlutter: { ...warm.wowFlutter, enabled: false },
    gainDrift: { ...warm.gainDrift, enabled: false },
  };
  song({ master: off });
  await mounted();
  for (const name of ["Wobble", "Movement"]) {
    fireEvent.keyDown(slider(name), { key: "Home" });
  }
  await wait();
  expect(now()).toEqual(off);
});

it("says Off only when the module is off", async () => {
  const warm = OLD_WARM;
  song({
    master: { ...warm, wowFlutter: { ...warm.wowFlutter, wowCents: 0 } },
  });
  await mounted();
  // Its flutter still sounds.
  expect(value("Wobble")).toBe("0 cents");
  await press(button("Show all settings"));
  await press(button("Wobble"));
  expect(value("Wobble")).toBe("Off");
});

it("makes a drag one undo step, and a press that changes nothing none", async () => {
  await mounted();
  const width = slider("Width");
  fireEvent.pointerDown(width, { button: 0, clientX: 0, pointerId: 1 });
  for (const clientX of [-10, -30, -60]) {
    fireEvent.pointerMove(width, { clientX, pointerId: 1 });
  }
  fireEvent.pointerUp(width, { pointerId: 1 });
  await wait();
  expect(now()?.stereo.widthPct).toBeLessThan(112);
  undo();
  expect(now()).toBeNull();
  await press(radio(/^Safe/));
  fireEvent.keyDown(slider("Wobble"), { key: "ArrowDown" });
  undo();
  expect(now()).toBeNull();
});

it("has every setting of the chain under Show all settings", async () => {
  await mounted();
  expect(screen.queryByRole("slider", { name: "Left/right delay" })).toBeNull();
  await press(button("Show all settings"));
  const all = screen.getByRole("group", { name: "All settings" });
  const names = (role: string) =>
    within(all)
      .getAllByRole(role)
      .map((el) => el.getAttribute("aria-label"));
  expect(names("slider")).toEqual([
    "Input trim",
    "Saturation drive",
    "Saturation mix",
    "Tape tone",
    "Low shelf",
    "Wow depth",
    "Wow speed",
    "Flutter depth",
    "Flutter speed",
    "Wow and flutter drift",
    "Stereo width",
    "Left and right difference",
    "Left/right delay",
    "Console tolerance amount",
    "Movement depth",
    "Movement speed",
    "Limiter ceiling",
    "Limiter release",
  ]);
  expect(within(all).getByLabelText("Saturation type")).toHaveValue("tape");
  // Every switch of the chain.
  expect(
    within(all)
      .getAllByRole("button", { pressed: true })
      .map((b) => b.getAttribute("aria-label")),
  ).toEqual(["Saturation", "Keep the level", "Stereo"]);
  expect(slider("Left/right delay")).toHaveAccessibleDescription(
    "Dulls the treble in mono.",
  );
  expect(value("Left/right delay")).toBe("0 samples");
});

it("shows Tone for tape only, as it does nothing to tube", async () => {
  song({ master: OLD_WARM });
  await mounted();
  await press(button("Show all settings"));
  expect(screen.queryByRole("slider", { name: "Tape tone" })).toBeNull();
  fireEvent.change(screen.getByLabelText("Saturation type"), {
    target: { value: "tape" },
  });
  await wait();
  expect(now()?.saturation.type).toBe("tape");
  expect(slider("Tape tone")).toBeVisible();
});

it("re-rolls console tolerance to another seed, once it is on", async () => {
  await mounted();
  await press(button("Show all settings"));
  expect(button("Re-roll")).toBeDisabled();
  await press(button("Console tolerance"));
  expect(now()?.stereo.consoleTolerance).toEqual({
    enabled: true,
    amountPct: 30,
    seed: 1,
  });
  await press(button("Re-roll"));
  const seed = now()?.stereo.consoleTolerance.seed ?? 1;
  expect(seed).not.toBe(1);
  const field = screen.getByLabelText("Console tolerance seed");
  expect(field).toHaveValue(String(seed));
  fireEvent.change(field, { target: { value: "99999999999" } });
  fireEvent.blur(field);
  expect(now()?.stereo.consoleTolerance.seed).toBe(2 ** 32 - 1);
});

it("compares without saying more than it knows", async () => {
  await mounted();
  expect(radio("Mastered")).toBeChecked();
  expect(screen.getByText("About the same loudness")).toBeVisible();
  await press(radio("Your mix"));
  expect(radio("Your mix")).toBeChecked();
});

it("makes the exact preview of the marked part, shows how far it is, and can stop", async () => {
  await mounted();
  const marker = slider("Marked 30 seconds");
  expect(marker).toHaveAttribute("aria-valuetext", "0:45 to 1:15");
  fireEvent.keyDown(marker, { key: "ArrowRight" });
  await wait();
  expect(marker).toHaveAttribute("aria-valuetext", "0:46 to 1:16");
  await press(button("Make exact preview"));
  await wait();
  expect(invoke).toHaveBeenCalledWith("render_preview", {
    projectId: "p",
    startSec: 46,
    endSec: 76,
  });
  await emit("job://progress", { jobId: "p1", phase: "rendering", pct: 40 });
  expect(
    screen.getByRole("progressbar", { name: "Exact preview progress" }),
  ).toHaveAttribute("aria-valuenow", "40");
  await press(button("Cancel"));
  expect(invoke).toHaveBeenCalledWith("job_cancel", { jobId: "p1" });
  expect(button("Make exact preview")).toBeVisible();
});

const exact = (startSec = 45) => ({
  path: "/p/cache/master/a.wav",
  startSec,
  durationSec: 30,
  lufsI: -14,
  truePeakDbtp: -1,
  mixLufsI: -20,
  shortTermMaxLufs: -12.1,
  lra: 4.2,
  songMixLufsI: -21,
  renderMs: 5,
});

it("plays the exact preview, and says when the song has changed since", async () => {
  await mounted();
  await press(button("Make exact preview"));
  await wait();
  await emit("job://done", { jobId: "p1", result: exact() });
  await screen.findByText(/You hear the exact preview/);
  expect(
    screen.getByText("Same loudness, so it's a fair comparison"),
  ).toBeVisible();
  fireEvent.keyDown(slider("Warmth"), { key: "ArrowUp" });
  await screen.findByText(/The song has changed since the exact preview/);
  expect(button("Make exact preview")).toBeVisible();
  undo();
  await press(
    await screen.findByRole("button", { name: "Play exact preview" }),
  );
  await screen.findByText(/You hear the exact preview/);
});

it("offers a preview of the new place once the marker has moved", async () => {
  await mounted();
  await press(button("Make exact preview"));
  await wait();
  await emit("job://done", { jobId: "p1", result: exact() });
  await screen.findByText(/You hear the exact preview/);
  expect(
    screen.queryByRole("button", { name: "Make exact preview" }),
  ).toBeNull();
  fireEvent.keyDown(slider("Marked 30 seconds"), { key: "PageDown" });
  expect(button("Make exact preview")).toBeVisible();
  // What is said is about the 30 seconds that it was made of.
  expect(
    screen.getByText(/You still hear the exact preview of 0:45 to 1:15/),
  ).toBeVisible();
  await press(button("Stop"));
  expect(
    screen.getByText("The exact preview of 0:45 to 1:15 is ready."),
  ).toBeVisible();
  fireEvent.keyDown(slider("Marked 30 seconds"), { key: "PageUp" });
  expect(screen.getByText("The exact preview is ready.")).toBeVisible();
});

it("reads the loudness and the peak of the exact preview, and says of what", async () => {
  await mounted();
  await press(button("Make exact preview"));
  await wait();
  await emit("job://done", { jobId: "p1", result: exact() });
  const readout = await screen.findByText(/^In those 30 seconds/);
  expect(readout).toHaveTextContent(
    "In those 30 seconds: −14.0 LUFS, loudest 3 s −12.1 LUFS, peak −1.0 dBTP, range 4.2 LU",
  );
  fireEvent.keyDown(slider("Warmth"), { key: "ArrowUp" });
  await wait();
  expect(screen.queryByText(/^In those 30 seconds/)).toBeNull();
});

it("makes the exact preview with ⌘B, and plays it once it is there", async () => {
  await mounted();
  const calls = () =>
    invoke.mock.calls.filter(([name]) => name === "render_preview").length;
  fireEvent.keyDown(document.body, { key: "b", metaKey: true, shiftKey: true });
  fireEvent.keyDown(document.body, { key: "b" });
  await wait();
  expect(calls()).toBe(0);
  fireEvent.keyDown(document.body, { key: "b", metaKey: true });
  await wait();
  // One at a time.
  fireEvent.keyDown(document.body, { key: "b", metaKey: true });
  await wait();
  expect(calls()).toBe(1);
  await emit("job://done", { jobId: "p1", result: exact() });
  await screen.findByText(/You hear the exact preview/);
  await press(button("Stop"));
  fireEvent.keyDown(document.body, { key: "b", metaKey: true });
  await screen.findByText(/You hear the exact preview/);
  expect(calls()).toBe(1);
});

it("leaves ⌘B alone while something is typed", async () => {
  await mounted();
  await press(button(/^Type Warmth/));
  const field = screen.getByRole("textbox", { name: "Warmth" });
  fireEvent.keyDown(field, { key: "b", metaKey: true });
  await wait();
  expect(invoke).not.toHaveBeenCalledWith("render_preview", expect.anything());
});

it("moves the marker by a drag, and the playhead by a click on it", async () => {
  await mounted();
  const marker = slider("Marked 30 seconds");
  const wave = marker.parentElement as HTMLElement;
  vi.spyOn(wave, "getBoundingClientRect").mockReturnValue({
    left: 0,
    width: 1200,
  } as DOMRect);
  fireEvent.pointerDown(marker, { button: 0, clientX: 500, pointerId: 1 });
  fireEvent.pointerMove(marker, { clientX: 600, pointerId: 1 });
  fireEvent.pointerUp(marker, { clientX: 600, pointerId: 1 });
  expect(marker).toHaveAttribute("aria-valuetext", "0:55 to 1:25");
  fireEvent.pointerDown(marker, { button: 0, clientX: 700, pointerId: 1 });
  fireEvent.pointerUp(marker, { clientX: 700, pointerId: 1 });
  expect(marker).toHaveAttribute("aria-valuetext", "0:55 to 1:25");
  await waitFor(() => {
    expect(screen.getByRole("timer")).toHaveTextContent("1:10 / 2:00");
  });
});

it("plays with Space, also from a slider, and has Mix's monitor and its keys", async () => {
  await mounted();
  fireEvent.keyDown(slider("Warmth"), { key: " ", code: "Space" });
  await waitFor(() => {
    expect(button("Pause")).toBeVisible();
  });
  fireEvent.keyDown(window, { code: "Digit2", key: "™", altKey: true });
  await wait();
  expect(radio("Mono")).toBeChecked();
});

const checks: Check[] = [
  {
    id: "loudness",
    measured: "master",
    status: "warning",
    reasons: ["quiet"],
    values: [
      { name: "lufsI", value: -17.79, unit: "LUFS" },
      { name: "truePeakDbtp", value: -1.05, unit: "dBTP" },
    ],
  },
  {
    id: "stereo-phase",
    measured: "master",
    status: "warning",
    ranges: [[5.7, 6.2]],
    values: [
      { name: "mean", value: 0.93, unit: "" },
      { name: "worst", value: -0.12, unit: "" },
    ],
  },
  {
    id: "loop-timing",
    measured: "mix",
    status: "unsure",
    values: [{ name: "lagMs", value: 7, unit: "ms" }],
  },
];

async function checked(): Promise<void> {
  await press(button("Check the song"));
  await wait();
  await emit("job://done", {
    jobId: "c1",
    result: { renderId: "same", checks },
  });
  await screen.findByRole("list", { name: "The mastered song" });
}

it("is empty before the first check, with one friendly line and no score", async () => {
  await mounted();
  const ready = within(screen.getByRole("region", { name: "Is it ready?" }));
  expect(ready.queryByRole("list")).toBeNull();
  expect(ready.getByText(/Nothing checked yet/)).toBeVisible();
  await press(button("Check the song"));
  await wait();
  await emit("job://progress", { jobId: "c1", phase: "rendering", pct: 30 });
  expect(
    screen.getByRole("progressbar", { name: "Check progress" }),
  ).toHaveAttribute("aria-valuenow", "30");
});

it("says what it found, about what, and what to do next", async () => {
  await mounted();
  await checked();
  const mastered = within(
    screen.getByRole("list", { name: "The mastered song" }),
  );
  const [quiet, peaks, stereo] = mastered.getAllByRole("listitem");
  expect(quiet).toHaveTextContent("Quieter than your target");
  expect(quiet).toHaveTextContent("−17.8 LUFS, target −14");
  // The mark is not only a colour: it is read aloud too.
  expect(
    within(quiet as HTMLElement).getByText("Look at this:"),
  ).toBeInTheDocument();
  expect(within(peaks as HTMLElement).getByText("Good:")).toBeInTheDocument();
  expect(
    within(screen.getByRole("list", { name: "Your mix" })).getByText(
      /Can't tell, trust your ear/,
    ),
  ).toBeVisible();

  await press(
    within(quiet as HTMLElement).getByRole("button", { name: "Open Mix" }),
  );
  expect(openMix).toHaveBeenCalledOnce();
  await press(
    within(stereo as HTMLElement).getByRole("button", {
      name: "Listen in mono",
    }),
  );
  expect(getMonitor().mode).toBe("mono");
  expect(button("Pause")).toBeVisible();
  expect(screen.getByRole("timer")).toHaveTextContent("0:05 / 2:00");
});

it("greys the results once the song has changed, and undo brings them back", async () => {
  await mounted();
  await checked();
  expect(screen.queryByText("Changed since the last check")).toBeNull();
  renderId = "other";
  await press(radio("−16 LUFS"));
  expect(screen.getByText("Changed since the last check")).toBeVisible();
  // As they were: also the target that was wanted then.
  expect(screen.getByText("−17.8 LUFS, target −14")).toBeVisible();
  await wait(350);
  expect(screen.getByText("Changed since the last check")).toBeVisible();
  renderId = "same";
  undo();
  await wait(350);
  expect(screen.queryByText("Changed since the last check")).toBeNull();
});

it("does not call a change that is not heard one", async () => {
  await mounted();
  await checked();
  act(() => {
    store.edit((d) => ({
      ...d,
      tracks: d.tracks.map((t) => ({ ...t, faderDb: -1 })),
    }));
  });
  expect(screen.getByText("Changed since the last check")).toBeVisible();
  await wait(350);
  expect(screen.queryByText("Changed since the last check")).toBeNull();
});

it("says why a check failed, and can try again", async () => {
  await mounted();
  await press(button("Check the song"));
  await wait();
  await emit("job://error", {
    jobId: "c1",
    code: "E_MIX_CHECK_FAILED",
    message: "A file is missing.",
  });
  expect(screen.getByRole("alert")).toHaveTextContent("A file is missing.");
  await press(button("Try again"));
  await wait();
  expect(invoke.mock.calls.filter(([c]) => c === "mix_check")).toHaveLength(2);
});

it("says in plain words that a Solo leaves the other tracks out", async () => {
  song({ tracks: [track("drums", { solo: true }), track("bass")] });
  await mounted();
  const note = screen.getByText(
    "Only Drums is mastered, because it is on Solo in Mix.",
  );
  const ready = screen.getByRole("region", { name: "Is it ready?" });
  expect(ready).toContainElement(note);
});

it("says nothing of Solo when no track has it, and names all that do", async () => {
  await mounted();
  expect(screen.queryByText(/on Solo in Mix\.$/)).toBeNull();
  act(() => {
    store.edit((d) => ({
      ...d,
      tracks: d.tracks.map((t) => ({ ...t, solo: true })),
    }));
  });
  expect(
    screen.getByText(
      "Only Drums and Bass are mastered, because they are on Solo in Mix.",
    ),
  ).toBeVisible();
});

it("leads on to Export with its one primary button", async () => {
  await mounted();
  const primary = screen
    .getAllByRole("button")
    .filter((b) => b.classList.contains("primary"));
  expect(primary.map((b) => b.textContent)).toEqual(["Continue to Export"]);
  await press(button("Continue to Export"));
  expect(goOn).toHaveBeenCalledOnce();
});

it("sends a song without stems to Split", async () => {
  song({ tracks: [] });
  render(<Song />);
  expect(
    await screen.findByText("No stems yet. Separate the track on Split first."),
  ).toBeVisible();
});
