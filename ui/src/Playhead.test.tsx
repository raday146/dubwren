/** The playhead over the stem waveforms of a track's screen (SPEC §4.4.3). */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { contexts, FakeContext } from "./prep/fakeAudio";
import { wav } from "./prep/playbackHelpers";
import Project from "./Project";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  convertFileSrc: (path: string) => `asset://${path}`,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: () => Promise.resolve(() => undefined),
}));

/** 10 s of audio. */
function file(name: string): Record<string, unknown> {
  return {
    name,
    wav: `/p/${name}.wav`,
    channels: 2,
    frames: 441_000,
    sampleRate: 44_100,
    peaks: [{ spp: 256, path: `/p/${name}.256.peaks` }],
  };
}

const STEMS = ["drums", "bass"].map((id) => ({
  id,
  name: id,
  role: "main",
  label: null,
  muted: false,
  variant: "raw",
  raw: file(id),
  prepped: null,
}));

const SOURCE = {
  projectDir: "/p/loop-1a2b3c",
  name: "Loop",
  sr: 44_100,
  channels: 2,
  durationSec: 10,
  lufsI: -11.8,
  truePeakDbtp: -1.2,
  warnings: [],
};

/** Animation frames that are asked for and not yet run. */
const frames = new Map<number, FrameRequestCallback>();
const requested = vi.fn();
const bars = vi.fn();

beforeEach(() => {
  frames.clear();
  contexts.length = 0;
  requested.mockReset();
  bars.mockReset();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (draw: FrameRequestCallback) => {
    requested();
    frames.set(++id, draw);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (n: number) => frames.delete(n));
  invoke.mockReset();
  invoke.mockImplementation((command: string) => {
    if (command === "source_waveform") return Promise.resolve(file("source"));
    if (command === "prep_tracks") return Promise.resolve(STEMS);
    if (command === "prep_list_presets") return Promise.resolve([]);
    return Promise.resolve(null);
  });
  vi.stubGlobal("AudioContext", FakeContext);
  // One [min, max] pair for each of two channels.
  const peaks = new Float32Array([-0.5, 0.5, -0.5, 0.5]).buffer;
  vi.stubGlobal("fetch", (url: string) =>
    Promise.resolve({
      ok: true,
      status: 206,
      arrayBuffer: () => Promise.resolve(url.endsWith(".wav") ? wav() : peaks),
    }),
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    fillRect: bars,
    fillStyle: "",
  } as unknown as CanvasRenderingContext2D);
  // Every waveform is 200 px wide, 10 px from the left.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({
    left: 10,
    width: 200,
  } as DOMRect);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function open(): Promise<void> {
  await act(async () => {
    render(
      <Project
        source={SOURCE}
        active
        onBack={() => undefined}
        onBusy={() => undefined}
      />,
    );
  });
}

async function press(name: string): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
}

/** Clicks waveform number `i` `clientX` px into the window. */
async function click(i: number, clientX: number): Promise<void> {
  const canvas = waveforms()[i];
  if (!canvas) throw new Error(`no waveform ${String(i)}`);
  await act(async () => {
    fireEvent.click(canvas, { clientX });
  });
}

/** Moves the audio clock to `time` and runs one animation frame. */
function frame(time: number): void {
  const ctx = contexts[0];
  if (ctx) ctx.currentTime = time;
  act(() => {
    const due = [...frames.values()];
    frames.clear();
    due.forEach((draw) => {
      draw(0);
    });
  });
}

const waveforms = (): HTMLElement[] =>
  screen.getAllByRole("img", { name: / waveform$/ });

/**
 * Where the playhead lies over each waveform, in percent, or `null` when nothing covers it.
 * The overlay's left edge is the line; everything right of it is dimmed as unplayed.
 */
function playheads(): (number | null)[] {
  return waveforms().map((canvas) => {
    const overlay =
      canvas.parentElement?.querySelector<HTMLElement>(".playhead");
    if (!overlay || overlay.hidden) return null;
    return Number(/translateX\((.*)%\)/.exec(overlay.style.transform)?.[1]);
  });
}

const time = (): string | null =>
  screen.getByRole("timer", { name: "Position" }).textContent;

// The fake clock starts at 2 s and playback 50 ms later, at 2.05.
describe("playhead", () => {
  it("follows the transport's clock, at one place on every stem", async () => {
    await open();
    await press("Play");
    frame(4.55);
    expect(playheads()).toEqual([25, 25]);
    expect(time()).toBe("0:02 / 0:10");
    frame(9.55);
    expect(playheads()).toEqual([75, 75]);
    expect(time()).toBe("0:07 / 0:10");
  });

  it("jumps to a click on any waveform, every stem from the same point", async () => {
    await open();
    await press("Play");
    frame(4.55);
    for (const [i, x] of [
      [0, 110], // half way
      [1, 170], // 80 %
    ] as const) {
      const before = contexts[0]?.sources.length ?? 0;
      await click(i, x);
      const at = (x - 10) / 20; // seconds into 10 s drawn over 200 px
      const old = contexts[0]?.sources.slice(before - 2, before) ?? [];
      old.forEach((s) => {
        expect(s.stop).toHaveBeenCalled();
      });
      const started = contexts[0]?.sources.slice(before) ?? [];
      expect(started).toHaveLength(2);
      started.forEach((s) => {
        expect(s.start.mock.calls[0]).toEqual([4.6, at]);
      });
      expect(playheads()).toEqual([at * 10, at * 10]);
    }
    expect(screen.getByRole("button", { name: "Pause" })).toBeEnabled();
  });

  it.each(["before the first Play", "while paused"])(
    "only moves the position on a click %s",
    async (when) => {
      await open();
      if (when === "while paused") {
        await press("Play");
        frame(4.55);
        await press("Pause");
      }
      const before = contexts[0]?.sources.length ?? 0;
      await click(1, 110);
      expect(contexts[0]?.sources.length ?? 0).toBe(before);
      expect(playheads()).toEqual([50, 50]);
      expect(time()).toBe("0:05 / 0:10");
      expect(screen.getByRole("button", { name: "Play" })).toBeEnabled();

      await press("Play");
      expect(contexts[0]?.sources[before]?.start.mock.calls[0]?.[1]).toBe(5);
    },
  );

  it("goes back to full colour on Stop, and on a click at the very start", async () => {
    await open();
    expect(playheads()).toEqual([null, null]);
    expect(time()).toBe("0:00 / 0:10");
    await click(0, 110);
    await press("Stop");
    expect(playheads()).toEqual([null, null]);
    expect(time()).toBe("0:00 / 0:10");
    await click(0, 110);
    await click(1, 2); // left of the drawing
    expect(playheads()).toEqual([null, null]);
    expect(screen.getByRole("button", { name: "Stop" })).toBeDisabled();
  });

  it("asks for no animation frame unless the stems are playing", async () => {
    await open();
    await click(0, 110);
    await press("Stop");
    expect(requested).not.toHaveBeenCalled();

    await press("Play");
    frame(4.55);
    for (const rest of ["Pause", "Stop"]) {
      await press(rest);
      requested.mockClear();
      frame(9);
      expect(frames.size).toBe(0);
      expect(requested).not.toHaveBeenCalled();
    }
  });

  it("moves the playhead without repainting the bars", async () => {
    await open();
    await vi.waitFor(() => expect(bars).toHaveBeenCalled());
    bars.mockClear();
    await press("Play");
    frame(4.55);
    frame(9.55);
    await click(1, 60);
    await press("Stop");
    expect(bars).not.toHaveBeenCalled();
  });
});
