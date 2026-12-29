/** `Guide | Loop` on the Split screen: the loop is one more stem of the stems' transport. */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { contexts } from "../prep/fakeAudio";
import { context, gates, press, row, stubAudio } from "../prep/playbackHelpers";
import PrepTracks, { type SplitLoop } from "../prep/PrepTracks";
import type { PrepTrack } from "../prep/types";
import type { ProjectDocument } from "../../../contracts/src/project";
import type { DocumentStore } from "../documentStore";

vi.mock("@tauri-apps/api/event", () => ({
  listen: () => Promise.resolve(() => undefined),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(() => Promise.resolve(undefined)),
  convertFileSrc: (path: string) => `asset://${path}`,
}));

beforeEach(stubAudio);
afterEach(() => {
  vi.unstubAllGlobals();
  contexts.length = 0;
});

const GUIDE: PrepTrack = {
  ...row("drums.guide", true),
  name: "drums",
  role: "guide",
  label: "guide",
};

const store = {
  subscribe: vi.fn(() => () => undefined),
  expectCoreWrite: vi.fn(),
  cancelCoreWrite: vi.fn(),
  load: vi.fn(() => Promise.resolve()),
  flush: vi.fn(() => Promise.resolve()),
} as unknown as DocumentStore;

function loop(withLoop = true, over: Partial<SplitLoop> = {}): SplitLoop {
  const doc = {
    bpm: { value: 92 },
    tracks: withLoop
      ? [
          {
            id: "loop",
            kind: "aux",
            name: "break",
            file: "layers/loop.wav",
            mute: false,
            offsetSec: 0.2,
            loop: { enabled: true },
            drumLoop: {
              guideTrackId: "drums.guide",
              align: null,
              nudgeMs: 0,
              seam: { mode: "fade", samples: 220 },
            },
          },
        ]
      : [],
  } as unknown as ProjectDocument;
  return {
    stem: withLoop
      ? {
          name: "loop",
          url: "asset:///p/cache/loops/loop.wav",
          place: { offsetSec: 0.2, loopSec: 2, lengthSec: 2, songSec: 10 },
        }
      : null,
    muted: false,
    slot: { projectId: "p", doc, store, file: null },
    ...over,
  };
}

function shown(l: SplitLoop = loop(), tracks = [row("no_drums"), GUIDE]) {
  const view = render(<PrepTracks projectId="p" tracks={tracks} loop={l} />);
  const adjust = screen.queryByRole("button", { name: "Adjust New drums" });
  if (adjust) fireEvent.click(adjust);
  return view;
}

const slot = (): HTMLElement =>
  screen.getByRole("listitem", { name: "New drums" });
const hear = (side: "Guide" | "Loop"): void => {
  fireEvent.click(within(slot()).getByRole("radio", { name: side }));
};

it("puts the slot directly under the guide row, and nowhere without a guide", () => {
  shown();
  const items = screen.getAllByRole("listitem");
  const guide = screen.getByRole("listitem", { name: "Old drums" });
  expect(items.indexOf(guide) + 1).toBe(items.indexOf(slot()));
});

it("shows no slot when the run has no drums guide", () => {
  shown(loop(), [row("no_drums")]);
  expect(screen.queryByRole("listitem", { name: "New drums" })).toBeNull();
});

it("starts out hearing the loop: the guide is muted, the loop is not", () => {
  shown();
  expect(within(slot()).getByRole("radio", { name: "Loop" })).toBeChecked();
});

it("plays the loop with the stems, at its place, looping", async () => {
  shown();
  await press("Play");
  const sources = context().sources;
  expect(sources).toHaveLength(3);
  const when = context().currentTime + 0.05;
  const looped = sources[2];
  expect(looped?.loop).toBe(true);
  expect(looped?.start).toHaveBeenCalledWith(when + 0.2, 0);
});

it("switches Guide | Loop by the two gates alone: no source starts or stops, so nothing clicks and nothing shifts", async () => {
  shown();
  await press("Play");
  const sources = context().sources.slice();
  const starts = sources.map((s) => s.start.mock.calls.length);
  const stops = sources.map((s) => s.stop.mock.calls.length);
  // Gates: no_drums, guide, loop. The guide is muted, the loop is heard.
  expect(gates()).toEqual([1, 0, 1]);

  await act(async () => {
    hear("Guide");
  });
  expect(gates()).toEqual([1, 1, 0]);
  expect(within(slot()).getByRole("radio", { name: "Guide" })).toBeChecked();
  // The gates ramp (§4.4.3): a time constant, never a jump.
  const ramp = context().gains[2]?.gain.setTargetAtTime.mock.lastCall;
  expect(ramp?.[2]).toBeGreaterThan(0);

  await act(async () => {
    hear("Loop");
  });
  expect(gates()).toEqual([1, 0, 1]);
  expect(context().sources).toEqual(sources);
  expect(sources.map((s) => s.start.mock.calls.length)).toEqual(starts);
  expect(sources.map((s) => s.stop.mock.calls.length)).toEqual(stops);
});

it("keeps the mute buttons of the guide in step with the switch", async () => {
  shown();
  hear("Guide");
  const guide = screen.getByRole("listitem", { name: "Old drums" });
  expect(
    within(guide).getByRole("button", { name: "Mute Old drums" }),
  ).toHaveAttribute("aria-pressed", "false");
});

it("claims neither side when the user mutes the loop's side by hand", async () => {
  shown();
  hear("Guide");
  fireEvent.click(
    within(screen.getByRole("listitem", { name: "Old drums" })).getByRole(
      "button",
      { name: "Mute Old drums" },
    ),
  );
  expect(
    within(slot()).getByRole("radio", { name: "Guide" }),
  ).not.toBeChecked();
  expect(within(slot()).getByRole("radio", { name: "Loop" })).not.toBeChecked();
});

it("has no A/B while there is no loop, but still the slot to load one", () => {
  shown(loop(false));
  expect(slot()).toHaveTextContent("Nothing here yet");
  expect(within(slot()).queryByRole("radiogroup")).toBeNull();
  expect(
    within(slot()).getByRole("button", { name: "Choose a file" }),
  ).toBeEnabled();
});

it("starts the loop again when it moves, so a nudge is heard at once", async () => {
  const view = shown();
  await press("Play");
  const before = context().sources.length;
  const l = loop();
  view.rerender(
    <PrepTracks
      projectId="p"
      tracks={[row("no_drums"), GUIDE]}
      loop={{
        ...l,
        stem: l.stem && {
          ...l.stem,
          place: {
            offsetSec: 0.207,
            loopSec: 2,
            lengthSec: 2,
            songSec: 10,
          },
        },
      }}
    />,
  );
  await vi.waitFor(() =>
    expect(context().sources.length).toBeGreaterThan(before),
  );
});
