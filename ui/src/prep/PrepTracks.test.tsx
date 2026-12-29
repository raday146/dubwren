import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { contexts, FakeContext } from "./fakeAudio";
import { wav } from "./playbackHelpers";
import PrepTracks from "./PrepTracks";
import type { PrepTrack, TrackFile } from "./types";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  convertFileSrc: (path: string) => `asset://${path}`,
}));

const STEMS = "/p/loop/stems/htdemucs-ab";

function file(wav: string, peaks: string): TrackFile {
  return {
    name: "x",
    wav,
    channels: 2,
    frames: 441_000,
    sampleRate: 44_100,
    peaks: [256, 1024, 4096].map((spp) => ({
      spp,
      path: `/p/loop/cache/peaks/${peaks}.${String(spp)}.peaks`,
    })),
  };
}

const NO_DRUMS: PrepTrack = {
  id: "no_drums",
  name: "no_drums",
  role: "main",
  label: null,
  muted: false,
  variant: "prepped",
  raw: file(`${STEMS}/derived/no_drums.minus.wav`, "derived/no_drums.minus"),
  prepped: file(`${STEMS}/prep/p-1/no_drums.wav`, "prep/no_drums"),
  lufsI: { raw: null, prepped: null },
};

const GUIDE: PrepTrack = {
  id: "drums.guide",
  name: "drums",
  role: "guide",
  label: "guide",
  muted: true,
  variant: "prepped",
  raw: file(`${STEMS}/drums.wav`, "drums"),
  prepped: file(`${STEMS}/prep/p-1/drums.guide.wav`, "prep/drums.guide"),
  lufsI: { raw: null, prepped: null },
};

const fetched: string[] = [];

beforeEach(() => {
  contexts.length = 0;
  fetched.length = 0;
  invoke.mockReset();
  invoke.mockResolvedValue(undefined);
  vi.stubGlobal("AudioContext", FakeContext);
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      fetched.push(url);
      return Promise.resolve({
        ok: true,
        status: 206,
        arrayBuffer: () =>
          Promise.resolve(url.endsWith(".peaks") ? new ArrayBuffer(64) : wav()),
      });
    }),
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    fillRect: vi.fn(),
    clearRect: vi.fn(),
    fillStyle: "",
  } as unknown as CanvasRenderingContext2D);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function shown(tracks: PrepTrack[] = [NO_DRUMS, GUIDE]): void {
  render(<PrepTracks projectId="loop" tracks={tracks} />);
}

function toggle(track: string): HTMLElement {
  return screen.getByRole("radiogroup", { name: `${track} source` });
}

describe("PrepTracks", () => {
  it("shows no_drums as a track and the guide muted and labelled", () => {
    shown();
    expect(screen.getByRole("listitem", { name: "Music" })).toBeInTheDocument();
    const guide = screen.getByRole("listitem", { name: "Old drums" });
    expect(within(guide).getByText("Guide, silent")).toBeInTheDocument();
    expect(
      within(guide).getByRole("button", { name: "Mute Old drums" }),
    ).toHaveAttribute("aria-pressed", "true");
    const lead = screen.getByRole("listitem", { name: "Music" });
    expect(within(lead).queryByText(/guide/i)).toBeNull();
    expect(
      within(lead).getByRole("button", { name: "Mute Music" }),
    ).toHaveAttribute("aria-pressed", "false");
  });

  it("shows stems by a readable name, not the file id", () => {
    shown();
    const lead = screen.getByRole("listitem", { name: "Music" });
    expect(within(lead).getByText("Music")).toBeInTheDocument();
    expect(lead).not.toHaveTextContent("no_drums");
  });

  it("gives every stem a Raw / Prep choice that starts on the track's variant", () => {
    shown();
    for (const name of ["Music", "Old drums"]) {
      const group = within(toggle(name));
      expect(group.getByRole("radio", { name: "Prep" })).toBeChecked();
      expect(group.getByRole("radio", { name: "Raw" })).not.toBeChecked();
    }
  });

  it("labels the row's buttons S and M, and says whose to a screen reader", () => {
    shown([NO_DRUMS]);
    expect(screen.getByRole("button", { name: "Solo Music" })).toHaveProperty(
      "textContent",
      "S",
    );
    expect(screen.getByRole("button", { name: "Mute Music" })).toHaveProperty(
      "textContent",
      "M",
    );
  });

  it("keeps one screen's choice apart from another's", () => {
    // Several Project screens stay mounted while their jobs run.
    shown([NO_DRUMS]);
    shown([NO_DRUMS]);
    for (const prep of screen.getAllByRole("radio", { name: "Prep" })) {
      expect(prep).toBeChecked();
    }
  });

  it("the toggle tells the core and plays the other file", async () => {
    shown();
    fireEvent.click(
      within(toggle("Music")).getByRole("radio", { name: "Raw" }),
    );
    expect(invoke).toHaveBeenCalledWith("prep_set_variant", {
      projectId: "loop",
      trackId: "no_drums",
      variant: "raw",
    });
    expect(
      within(toggle("Music")).getByRole("radio", { name: "Raw" }),
    ).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    await vi.waitFor(() => expect(contexts[0]?.sources).toHaveLength(2));
    expect(fetched).toContain(`asset://${STEMS}/derived/no_drums.minus.wav`);
    expect(fetched).not.toContain(`asset://${STEMS}/prep/p-1/no_drums.wav`);

    fireEvent.click(
      within(toggle("Music")).getByRole("radio", { name: "Prep" }),
    );
    expect(invoke).toHaveBeenLastCalledWith("prep_set_variant", {
      projectId: "loop",
      trackId: "no_drums",
      variant: "prepped",
    });
    await vi.waitFor(() => expect(contexts[0]?.sources).toHaveLength(4));
    expect(fetched).toContain(`asset://${STEMS}/prep/p-1/no_drums.wav`);
  });

  it("draws the waveform of the side that plays", async () => {
    shown([NO_DRUMS]);
    await vi.waitFor(() =>
      expect(fetched).toContain(
        "asset:///p/loop/cache/peaks/prep/no_drums.256.peaks",
      ),
    );
    fireEvent.click(
      within(toggle("Music")).getByRole("radio", { name: "Raw" }),
    );
    await vi.waitFor(() =>
      expect(fetched).toContain(
        "asset:///p/loop/cache/peaks/derived/no_drums.minus.256.peaks",
      ),
    );
  });

  it("cannot switch to Prep before a prepped file exists", () => {
    shown([{ ...NO_DRUMS, variant: "raw", prepped: null }]);
    const group = within(toggle("Music"));
    expect(group.getByRole("radio", { name: "Prep" })).toBeDisabled();
    expect(group.getByRole("radio", { name: "Raw" })).toBeChecked();
  });

  it("says when the core refuses the toggle and keeps the old side", async () => {
    invoke.mockRejectedValue("`no_drums` has no prepped file yet.");
    shown();
    fireEvent.click(
      within(toggle("Music")).getByRole("radio", { name: "Raw" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "no prepped file",
    );
    expect(
      within(toggle("Music")).getByRole("radio", { name: "Prep" }),
    ).toBeChecked();
  });

  it("offers a refused toggle again, with Copy diagnostics", async () => {
    invoke.mockRejectedValueOnce("The project is busy.");
    shown();
    fireEvent.click(
      within(toggle("Music")).getByRole("radio", { name: "Raw" }),
    );
    await screen.findByRole("alert");
    expect(
      screen.getByRole("button", { name: "Copy diagnostics" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      within(toggle("Music")).getByRole("radio", { name: "Raw" }),
    ).toBeChecked();
    expect(invoke).toHaveBeenLastCalledWith("prep_set_variant", {
      projectId: "loop",
      trackId: "no_drums",
      variant: "raw",
    });
  });
});
