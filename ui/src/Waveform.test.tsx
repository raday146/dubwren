import { render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Waveform } from "./Waveform";
import type { TrackFile } from "./prep/types";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => `asset://${path}`,
}));

const PROJECT = "/p/loop-1a2b3c";
const STEMS = `${PROJECT}/stems/htdemucs-ab12`;

function track(name: string): TrackFile {
  return {
    name,
    wav: `${STEMS}/${name}.wav`,
    channels: 2,
    frames: 441_000, // 10 s: 551 samples per pixel on an 800 px canvas
    sampleRate: 44_100,
    peaks: [256, 1024, 4096].map((spp) => ({
      spp,
      path: `${PROJECT}/cache/peaks/htdemucs-ab12/${name}.${spp}.peaks`,
    })),
  };
}

/** One 256-sample pixel per entry is plenty: 2 channels x 4 pixels of [-0.5, 0.5]. */
function peakBytes(peak = 0.5): ArrayBuffer {
  const view = new DataView(new ArrayBuffer(2 * 4 * 2 * 4));
  for (let i = 0; i < 16; i++)
    view.setFloat32(i * 4, i % 2 ? peak : -peak, true);
  return view.buffer;
}

const fetched: string[] = [];
const bars = vi.fn();
const audioContext = vi.fn();

beforeEach(() => {
  fetched.length = 0;
  bars.mockReset();
  vi.stubGlobal("AudioContext", audioContext);
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      fetched.push(url);
      return Promise.resolve({
        arrayBuffer: () => Promise.resolve(peakBytes()),
      });
    }),
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    fillRect: bars,
    clearRect: vi.fn(),
    fillStyle: "",
  } as unknown as CanvasRenderingContext2D);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Waveform", () => {
  it("draws from one peak level and never decodes audio to do it", async () => {
    render(<Waveform track={track("drums")} />);
    await vi.waitFor(() => expect(bars).toHaveBeenCalled());
    expect(fetched).toEqual([
      `asset://${PROJECT}/cache/peaks/htdemucs-ab12/drums.256.peaks`,
    ]);
    expect(audioContext).not.toHaveBeenCalled();
  });

  // 48 dB range, two 32 px bands: -20 dB reaches 28/48 of a half band either way.
  it("draws levels on a dB scale, so a quiet stem is readable", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve({
        arrayBuffer: () => Promise.resolve(peakBytes(0.1)),
      }),
    );
    render(<Waveform track={track("bass")} />);
    await vi.waitFor(() => expect(bars).toHaveBeenCalled());
    expect(bars.mock.calls[0]?.[3]).toBeCloseTo((28 / 48) * 32, 3);
  });

  describe("on a Retina screen", () => {
    let shown = { width: 930, height: 64 };

    beforeEach(() => {
      shown = { width: 930, height: 64 };
      vi.stubGlobal("devicePixelRatio", 2);
      vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(
        () => shown.width,
      );
      vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(
        () => shown.height,
      );
    });

    it("draws one bar per device pixel of the size it is shown at", async () => {
      const view = render(<Waveform track={track("drums")} />);
      await vi.waitFor(() => expect(bars).toHaveBeenCalled());
      const canvas = view.getByRole("img");
      expect(canvas).toHaveAttribute("width", "1860");
      expect(canvas).toHaveAttribute("height", "128");
      expect(bars).toHaveBeenCalledTimes(2 * 1860);
    });

    it("redraws when that size changes, without fetching again", async () => {
      let resized = (): void => undefined;
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(callback: () => void) {
            resized = callback;
          }
          observe(): void {}
          disconnect(): void {}
        },
      );
      const view = render(<Waveform track={track("drums")} />);
      await vi.waitFor(() => expect(bars).toHaveBeenCalled());
      shown = { width: 500, height: 40 };
      resized();
      expect(view.getByRole("img")).toHaveAttribute("width", "1000");
      expect(view.getByRole("img")).toHaveAttribute("height", "80");
      expect(fetched).toHaveLength(1);
    });
  });
});

describe("Waveform of a layer on the timeline", () => {
  const span = { offsetSec: 4, lengthSec: 2 };
  function transport() {
    let watcher: (seconds: number) => void = () => undefined;
    return {
      duration: 10,
      seek: vi.fn(),
      watch: (w: (seconds: number) => void) => {
        watcher = w;
        return () => undefined;
      },
      at: (seconds: number) => {
        watcher(seconds);
      },
    };
  }

  it("seeks to where the click is on the timeline, not in the file", () => {
    const t = transport();
    const view = render(
      <Waveform track={track("rain")} transport={t} span={span} />,
    );
    const wave = view.container.querySelector(".wave") as HTMLElement;
    vi.spyOn(wave, "getBoundingClientRect").mockReturnValue({
      left: 100,
      width: 200,
    } as DOMRect);
    wave.click();
    // jsdom clicks at x = 0: the left edge of the clip, the offset itself.
    expect(t.seek).toHaveBeenCalledWith(4);
  });

  it("draws every repeat of a loop in one canvas, from one peak file", async () => {
    // 1000 repeats of 10 ms.
    const loop = { fromSec: 10, startSec: 0, periodSec: 0.01 };
    const view = render(
      <Waveform
        track={track("kit")}
        span={{ offsetSec: 10, lengthSec: 10, loop }}
      />,
    );
    await vi.waitFor(() => expect(bars).toHaveBeenCalled());
    expect(view.container.querySelectorAll("canvas")).toHaveLength(1);
    // A bar per pixel of the canvas and channel, however many repeats there are.
    expect(bars).toHaveBeenCalledTimes(2 * 800);
    expect(fetched).toHaveLength(1);
  });

  it("draws its own part of the playhead: veiled before it, gone after it", () => {
    const t = transport();
    const view = render(
      <Waveform track={track("rain")} transport={t} span={span} />,
    );
    const head = view.container.querySelector(".playhead") as HTMLElement;
    t.at(1);
    expect(head.hidden).toBe(false);
    expect(head.style.transform).toBe("translateX(0%)");
    expect(head.style.borderLeftColor).toBe("transparent");
    t.at(5);
    expect(head.style.transform).toBe("translateX(50%)");
    expect(head.style.borderLeftColor).toBe("");
    t.at(6.5);
    expect(head.hidden).toBe(true);
  });
});
