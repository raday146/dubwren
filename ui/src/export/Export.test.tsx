/** The Export screen (SPEC §4.7.5, §5.3) over a fake core. */
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { ProjectDocument, Track } from "../../../contracts/src/project";
import { DocumentStore } from "../documentStore";
import type { Song } from "../Library";
import Export from "./Export";
import { useSongExport } from "./useSongExport";

const invoke = vi.hoisted(() => vi.fn());
const openDialog = vi.hoisted(() => vi.fn());
const events = vi.hoisted(() => new Map<string, Set<(e: unknown) => void>>());
vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  convertFileSrc: (path: string) => `asset://${path}`,
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openDialog }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string, handler: (e: unknown) => void) => {
    const all = events.get(name) ?? new Set();
    events.set(name, all.add(handler));
    return Promise.resolve(() => all.delete(handler));
  },
}));

const track = (id: string, patch: Partial<Track> = {}): Track =>
  ({
    id,
    kind: "stem",
    name: id,
    mute: false,
    solo: false,
    ...patch,
  }) as Track;

const listed = (id: string, patch: Partial<Song> = {}): Song => ({
  projectDir: `/Users/me/Music/Dubwren/Projects/${id}`,
  name: id,
  sr: 44_100,
  channels: 2,
  durationSec: 128,
  lufsI: null,
  truePeakDbtp: null,
  warnings: [],
  importedAt: 1,
  savedAt: 1,
  bpm: 84,
  stemCount: 4,
  hasGuide: false,
  hasDrumLoop: false,
  hasExports: false,
  peaks: null,
  sound: "warm",
  exportProblem: null,
  ...patch,
});

let store: DocumentStore;
let disk: ProjectDocument;
let songs: Song[];
const openMix = vi.fn();

function song(patch: Partial<ProjectDocument> = {}): void {
  disk = {
    schemaVersion: 7,
    id: "p",
    name: "9 AM",
    tracks: [track("drums"), track("no_drums")],
    hybridBus: null,
    master: null,
    export: { title: "", artist: "" },
    updatedAt: "r0",
    ...patch,
  } as ProjectDocument;
  let revision = 0;
  store = new DocumentStore("p", {
    open: () => Promise.resolve(disk),
    save: (doc) => {
      const updatedAt = `r${String(++revision)}`;
      disk = { ...doc, updatedAt };
      return Promise.resolve({ saved: true, updatedAt });
    },
  });
}

beforeEach(() => {
  events.clear();
  openMix.mockReset();
  openDialog.mockReset();
  song();
  songs = [listed("p", { name: "9 AM" })];
  invoke.mockReset();
  invoke.mockImplementation((command: string, args?: unknown) => {
    switch (command) {
      case "project_list":
        return Promise.resolve(songs);
      case "export_name": {
        const { doc } = args as { doc: ProjectDocument };
        const { title, artist } = doc.export;
        return Promise.resolve(
          [title || doc.name, artist].filter(Boolean).join(" - "),
        );
      }
      case "export_songs":
        return Promise.resolve({ jobId: "e1" });
      case "job_cancel":
      case "export_reveal":
        return Promise.resolve();
      default:
        return Promise.reject(new Error(command));
    }
  });
});

afterEach(cleanup);

const wait = (ms = 20): Promise<void> =>
  act(() => new Promise<void>((done) => setTimeout(done, ms)));
const emit = (name: string, payload: object): Promise<void> =>
  act(async () => {
    events.get(name)?.forEach((handler) => {
      handler({ payload: { jobId: "e1", ...payload } });
    });
  });
const calls = (command: string): unknown[] =>
  invoke.mock.calls.filter(([c]) => c === command).map(([, args]) => args);

function Screen(): React.JSX.Element {
  const exporting = useSongExport("p", store);
  return (
    <Export
      projectId="p"
      projectDir="/Users/me/Music/Dubwren/Projects/p"
      store={store}
      exporting={exporting}
      onOpenMix={openMix}
    />
  );
}

async function show(): Promise<void> {
  render(<Screen />);
  await wait();
}

const button = (name: string): HTMLElement =>
  screen.getByRole("button", { name });
const tick = (name: RegExp): HTMLElement =>
  screen.getByRole("checkbox", { name });
const card = () => within(screen.getByRole("region", { name: "Export" }));

const file = (kind: string, name: string) => ({
  kind,
  name,
  path: `/x/${name}`,
  format: "pcm24",
  lufsI: -14.04,
  truePeakDbtp: -1.02,
});
const done = (id: string, name: string) => ({
  projectId: id,
  files: [file("master", name)],
  manifest: "/m",
  error: null,
});
const broken = (id: string) => ({
  projectId: id,
  files: [],
  manifest: null,
  error: { code: "E_EXPORT_FAILED", message: "bass.wav is damaged." },
});

it("exports the finished song at 44.1 kHz until something else is chosen, and shows each file's format", async () => {
  await show();
  expect(tick(/^Finished song/)).toBeChecked();
  expect(tick(/Mastered: Warm, −14 LUFS\s*WAV, 24-bit$/)).toBeVisible();
  expect(tick(/^Mix without mastering.*WAV, 32-bit float$/)).not.toBeChecked();
  expect(tick(/^Stems from your mix.*WAV, 32-bit float$/)).not.toBeChecked();
  expect(screen.queryByText(/ISRC/)).toBeNull();
  expect(card().getByText("9 AM.wav")).toBeVisible();
  expect(
    card().getByText(
      "Will be saved in Music, Dubwren, Projects, p, renders, exports",
    ),
  ).toBeVisible();
  fireEvent.click(button("Export"));
  await wait();
  expect(calls("export_songs")).toEqual([
    {
      projectId: "p",
      projectIds: ["p"],
      settings: { files: ["master"], sampleRate: 44100, folder: null },
    },
  ]);
  expect(store.snapshot().canUndo).toBe(false);
});

it("sends the files, the rate and the folder that were chosen", async () => {
  openDialog.mockResolvedValue("/Volumes/Work/Masters");
  await show();
  fireEvent.click(tick(/^Mix without/));
  fireEvent.click(tick(/^Stems/));
  fireEvent.click(screen.getByRole("radio", { name: "48 kHz, video" }));
  fireEvent.click(button("Choose another folder"));
  await wait();
  expect(openDialog).toHaveBeenCalledWith({ directory: true });
  expect(
    card().getByText("9 AM.wav, 9 AM (Mix).wav, 9 AM (Stems)"),
  ).toBeVisible();
  expect(
    card().getByText("Will be saved in Volumes, Work, Masters"),
  ).toBeVisible();
  // Closing the dialog keeps the folder.
  openDialog.mockResolvedValue(null);
  fireEvent.click(button("Choose another folder"));
  await wait();
  fireEvent.click(button("Export"));
  await wait();
  expect(calls("export_songs")).toMatchObject([
    {
      settings: {
        files: ["master", "mix", "stems"],
        sampleRate: 48000,
        folder: "/Volumes/Work/Masters",
      },
    },
  ]);
});

it("saves an MP3 only when asked, and only with the finished song", async () => {
  await show();
  const mp3 = screen.getByRole("checkbox", { name: /Also save an MP3/ });
  const finished = screen.getByRole("checkbox", { name: /Finished song/ });
  expect(mp3).not.toBeChecked();
  fireEvent.click(mp3);
  expect(card().getByText("9 AM.wav, 9 AM.mp3")).toBeVisible();
  fireEvent.click(finished);
  expect(mp3).toBeDisabled();
  expect(mp3).not.toBeChecked();
  fireEvent.click(finished);
  fireEvent.click(screen.getByRole("button", { name: "Export" }));
  await wait();
  expect(calls("export_songs")[0]).toMatchObject({
    // In the order they were ticked; the core makes them in its own.
    settings: { files: ["mp3", "master"] },
  });
});

it("shows the MP3's real peak, and says so above -1.0 dBTP", async () => {
  await show();
  fireEvent.click(screen.getByRole("button", { name: "Export" }));
  await wait();
  const file = (kind: string, name: string, truePeakDbtp: number): object => ({
    kind,
    name,
    path: `/out/${name}`,
    lufsI: -14,
    truePeakDbtp,
  });
  await emit("job://done", {
    result: {
      songs: [
        {
          projectId: "p",
          files: [
            file("master", "9 AM.wav", -1.02),
            file("mp3", "9 AM.mp3", -0.96),
          ],
          error: null,
        },
      ],
      cancelled: false,
    },
  });
  const said = screen.getAllByText(/Measured in the file/);
  expect(said[0]).toHaveTextContent("peak −1.0 dBTP");
  expect(said[0]).not.toHaveTextContent("above");
  expect(said[1]).toHaveTextContent(
    "peak −0.96 dBTP, above −1.0 dBTP: MP3 can raise peaks. The WAV is as it was.",
  );
});

it("is off, with the reason, when no file is chosen", async () => {
  await show();
  fireEvent.click(tick(/^Finished song/));
  expect(button("Export")).toBeDisabled();
  expect(button("Export")).toHaveAccessibleDescription(
    "Choose at least one file to export.",
  );
  fireEvent.keyDown(window, { key: "e", code: "KeyE", metaKey: true });
  await wait();
  expect(calls("export_songs")).toEqual([]);
});

it("is off, with the reason, when this song can't be exported", async () => {
  songs = [listed("p", { exportProblem: "Every track is muted" })];
  await show();
  expect(button("Export")).toBeDisabled();
  expect(button("Export")).toHaveAccessibleDescription(
    "This song can't be exported. Every track is muted.",
  );
});

it("saves the further song details, digits only for year and track number", async () => {
  render(<Screen />);
  await wait();
  const type = (name: string, value: string): void => {
    fireEvent.change(screen.getByRole("textbox", { name }), {
      target: { value },
    });
  };
  type("Album", "Night Drive");
  type("Genre", "Lo-fi");
  type("Year", "in 2026!");
  type("Track number", "a12345");
  expect(store.snapshot().doc?.export).toEqual({
    title: "",
    artist: "",
    album: "Night Drive",
    genre: "Lo-fi",
    year: "2026",
    track: "123",
  });
});

it("saves title and artist with the song, one undo step for each visit", async () => {
  await show();
  const title = screen.getByRole("textbox", { name: "Title" });
  const artist = screen.getByRole("textbox", { name: "Artist" });
  fireEvent.focus(title);
  for (const value of ["R", "Ra", "Rain"]) {
    fireEvent.change(title, { target: { value } });
  }
  fireEvent.focus(artist);
  fireEvent.change(artist, { target: { value: "Zoë" } });
  await wait();
  expect(card().getByText("Rain - Zoë.wav")).toBeVisible();
  // ⌘E also from the field, and what was typed is saved first.
  fireEvent.keyDown(artist, { key: "e", code: "KeyE", metaKey: true });
  await wait();
  expect(disk.export).toEqual({ title: "Rain", artist: "Zoë" });
  expect(calls("export_songs")).toHaveLength(1);

  const undo = { key: "z", code: "KeyZ", metaKey: true };
  fireEvent.keyDown(window, undo);
  expect(artist).toHaveValue("");
  expect(title).toHaveValue("Rain");
  fireEvent.keyDown(window, undo);
  expect(title).toHaveValue("");
  fireEvent.keyDown(window, { ...undo, shiftKey: true });
  expect(title).toHaveValue("Rain");
});

it("names what is not in the stems: Room, Glue, both, or nothing", async () => {
  const bus = (enabled: boolean, room: boolean, glue: boolean) =>
    ({
      enabled,
      room: { enabled: room },
      glue: { enabled: glue },
    }) as ProjectDocument["hybridBus"];
  for (const [hybridBus, says] of [
    [bus(true, true, true), "Room and Glue work on all tracks together"],
    [bus(true, false, true), "Glue works on all tracks together"],
    [bus(true, false, false), null],
    [bus(false, true, true), null],
    [null, null],
  ] as const) {
    song({ hybridBus });
    await show();
    const text = tick(/^Stems/).closest("label")?.textContent ?? "";
    if (says) expect(text).toContain(says);
    else expect(text).not.toContain("together");
    cleanup();
  }
});

it("says when only soloed tracks are exported", async () => {
  song({ tracks: [track("no_drums", { solo: true }), track("bass")] });
  await show();
  expect(
    screen.getByText("Only Music is exported, because it is on Solo in Mix."),
  ).toBeVisible();
  fireEvent.click(button("Open Mix"));
  expect(openMix).toHaveBeenCalled();
});

it("offers every other song, and says why one can't be exported", async () => {
  songs.push(
    listed("rain", { sound: "vintage" }),
    listed("air", { exportProblem: "Not split yet" }),
  );
  await show();
  const others = within(
    screen.getByRole("region", { name: "Export more songs too" }),
  );
  expect(others.getAllByRole("checkbox")).toHaveLength(2);
  expect(others.getByText("Mastered: Vintage")).toBeVisible();
  const air = others.getByRole("checkbox", { name: /air.*Not split yet/ });
  expect(air).toBeDisabled();
  fireEvent.click(others.getByRole("checkbox", { name: /rain/ }));
  expect(card().getByText("9 AM.wav and 1 more song")).toBeVisible();
  expect(
    card().getByText("Each song will be saved in its own exports folder"),
  ).toBeVisible();
  fireEvent.click(button("Export"));
  await wait();
  expect(calls("export_songs")).toMatchObject([{ projectIds: ["p", "rain"] }]);
});

it("shows real progress, and a cancel says that nothing was saved", async () => {
  await show();
  fireEvent.click(button("Export"));
  await wait();
  expect(card().getByRole("status")).toHaveTextContent("Starting…");
  expect(tick(/^Finished song/)).toBeDisabled();
  await emit("job://progress", { phase: "mastering", pct: 40, projectId: "p" });
  expect(card().getByRole("status")).toHaveTextContent("Mastering and saving…");
  expect(
    screen.getByRole("progressbar", { name: "Export progress" }),
  ).toHaveAttribute("aria-valuenow", "40");
  expect(screen.queryByRole("button", { name: "Export" })).toBeNull();
  fireEvent.click(button("Cancel"));
  expect(calls("job_cancel")).toEqual([{ jobId: "e1" }]);
  // Until the engine has let go, also when it still reports: no second export beside this one.
  await emit("job://progress", { phase: "mastering", pct: 45, projectId: "p" });
  expect(card().getByRole("status")).toHaveTextContent("Stopping…");
  expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Export" })).toBeNull();
  await emit("job://done", { result: { songs: [], cancelled: true } });
  expect(card().getByRole("status")).toHaveTextContent(
    "Export cancelled. No new files.",
  );
  expect(button("Export")).toBeEnabled();
});

it("shows what was measured in the files, and shows them in Finder", async () => {
  await show();
  fireEvent.click(button("Export"));
  await wait();
  const stems = {
    ...file("stems", "9 AM (Stems)"),
    lufsI: null,
    truePeakDbtp: null,
  };
  const one = done("p", "9 AM (2).wav");
  await emit("job://done", {
    result: {
      songs: [{ ...one, files: [...one.files, stems] }],
      cancelled: false,
    },
  });
  expect(card().getByRole("status")).toHaveTextContent("Your song is ready");
  expect(card().getByText("9 AM (2).wav")).toBeVisible();
  expect(
    card().getByText("Measured in the file: −14.0 LUFS, peak −1.0 dBTP"),
  ).toBeVisible();
  expect(card().getByText("One file per track")).toBeVisible();
  fireEvent.click(button("Show in Finder"));
  expect(calls("export_reveal")).toEqual([{ path: "/x/9 AM (2).wav" }]);
  invoke.mockImplementationOnce(() =>
    Promise.reject("That file is no longer there."),
  );
  fireEvent.click(button("Show in Finder"));
  await wait();
  expect(card().getByRole("alert")).toHaveTextContent(
    "That file is no longer there.",
  );
  fireEvent.click(button("Export again"));
  expect(card().queryByRole("alert")).toBeNull();
  expect(button("Export")).toBeEnabled();
});

it("lists what worked and what didn't, and tries only the failed songs again", async () => {
  songs.push(listed("rain"), listed("fog"));
  await show();
  fireEvent.click(tick(/rain/));
  fireEvent.click(tick(/fog/));
  fireEvent.click(button("Export"));
  await wait();
  await emit("job://progress", { phase: "mixing", pct: 40, projectId: "rain" });
  expect(card().getByText("Song 2 of 3: rain")).toBeVisible();
  await emit("job://done", {
    result: {
      songs: [done("p", "9 AM.wav"), broken("rain"), done("fog", "fog.wav")],
      cancelled: false,
    },
  });
  expect(card().getByRole("status")).toHaveTextContent(
    "2 of 3 songs are ready",
  );
  const rows = card().getAllByRole("listitem");
  expect(rows.map((row) => row.textContent)).toEqual([
    expect.stringContaining("9 AM.wav"),
    expect.stringContaining("bass.wav is damaged."),
    expect.stringContaining("fog.wav"),
  ]);
  expect(button("Show fog in Finder")).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Show rain in Finder" }),
  ).toBeNull();
  fireEvent.click(button("Try the failed songs again"));
  await wait();
  expect(calls("export_songs")[1]).toMatchObject({ projectIds: ["rain"] });
});

it("keeps the songs that were finished before a cancel", async () => {
  songs.push(listed("rain"));
  await show();
  fireEvent.click(tick(/rain/));
  fireEvent.click(button("Export"));
  await wait();
  fireEvent.click(button("Cancel"));
  await emit("job://done", {
    result: { songs: [done("p", "9 AM.wav")], cancelled: true },
  });
  expect(card().getByRole("status")).toHaveTextContent(
    "Export cancelled. 1 of 2 songs are saved.",
  );
  expect(button("Show 9 AM in Finder")).toBeVisible();
});

it("says why an export could not start, and tries it again", async () => {
  await show();
  invoke.mockImplementationOnce(() =>
    Promise.reject("That folder no longer exists."),
  );
  fireEvent.click(button("Export"));
  await wait();
  expect(card().getByRole("alert")).toHaveTextContent(
    "That folder no longer exists.",
  );
  fireEvent.click(button("Try again"));
  await wait();
  expect(calls("export_songs")).toHaveLength(2);
});

it("has nothing to export before the song is split", async () => {
  song({ tracks: [] });
  await show();
  expect(
    screen.getByText("No stems yet. Separate the track on Split first."),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: "Export" })).toBeNull();
});
