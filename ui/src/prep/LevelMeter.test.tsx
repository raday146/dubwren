/** The level meter on each stem row (SPEC §4.4.2, §6 M1.5). */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FakeContext } from "./fakeAudio";
import { context, gates, press, row, stubAudio } from "./playbackHelpers";
import PrepTracks from "./PrepTracks";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: () => Promise.resolve(),
  convertFileSrc: (path: string) => `asset://${path}`,
}));

beforeEach(() => {
  stubAudio();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function show(): void {
  render(
    <PrepTracks projectId="loop-1a2b3c" tracks={[row("drums"), row("bass")]} />,
  );
}

/** What the worklet of the `i`th stem posts. */
function post(i: number, peak: number, rms: number): void {
  const onmessage = context().meters[i]?.port.onmessage;
  if (!onmessage) throw new Error(`no meter ${String(i)}`);
  act(() => onmessage({ data: { peak, rms } }));
}

function meter(stem: string): HTMLElement {
  return screen.getByRole("meter", { name: `${stem} level` });
}

/** What a stem's meter says, and how far its two bars reach. */
function reading(stem: string): (string | null | undefined)[] {
  const el = meter(stem);
  const bar = (kind: string): string | undefined =>
    el.querySelector<HTMLElement>(`.level-${kind}`)?.style.transform;
  return [el.getAttribute("aria-valuetext"), bar("peak"), bar("rms")];
}

const EMPTY = ["silent", "scaleX(0)", "scaleX(0)"];
const NO_READING = ["no reading", "scaleX(0)", "scaleX(0)"];

describe("level meters", () => {
  it("sits on every stem row, empty before the first Play", () => {
    show();
    for (const stem of ["Drums", "Bass"]) {
      const item = screen.getByRole("listitem", { name: stem });
      expect(within(item).getByRole("meter")).toBe(meter(stem));
      expect(reading(stem)).toEqual(EMPTY);
    }
  });

  it("shows the peak and RMS its worklet posts, on a dB scale", async () => {
    show();
    await press("Play");
    post(0, 1, 0.25);
    // 0 dBFS fills the bar; −12.04 dB of a 48 dB scale is three quarters of it.
    expect(reading("Drums")[0]).toBe("peak 0 dB, RMS -12 dB");
    expect(reading("Drums")[1]).toBe("scaleX(1)");
    expect(reading("Drums")[2]).toMatch(/^scaleX\(0\.749/);
    expect(meter("Drums")).toHaveAttribute("aria-valuenow", "0");
    // Bass has posted nothing yet.
    expect(reading("Bass")).toEqual(NO_READING);
  });

  it("is fed by the stem's gate, so it reads what is heard", async () => {
    show();
    await press("Mute Drums");
    await press("Play");
    const { gains, meters, sources } = context();
    expect(meters.map((m) => m.processor)).toEqual(["meter", "meter"]);
    meters.forEach((m, i) => {
      expect(gains[i]?.connect).toHaveBeenCalledWith(m);
      expect(sources[i]?.connect).not.toHaveBeenCalledWith(m);
      // A node the destination never pulls may never run; the worklet's output is silence.
      expect(m.connect).toHaveBeenCalledWith(context().destination);
    });
    // The muted stem's meter hangs off a closed gate.
    expect(gains[0]?.gain.value).toBe(0);
  });

  it("reads silent below the floor of its scale", async () => {
    show();
    await press("Play");
    // -120 dB, on a scale that ends at -48.
    post(0, 1e-6, 1e-6);
    expect(reading("Drums")).toEqual(EMPTY);
    // A peak on the scale with an RMS below it: the RMS stops at the floor.
    post(0, 0.01, 1e-6);
    expect(reading("Drums")[0]).toBe("peak -40 dB, RMS -48 dB");
  });

  // Both change the gate the meter hangs off, so what it reads falls with the sound.
  it.each([
    { button: "Mute Bass", how: "muted" },
    { button: "Solo Drums", how: "silenced by a solo" },
  ])("closes the gate before the meter of a stem $how mid-play", async (c) => {
    show();
    await press("Play");
    expect(gates()).toEqual([1, 1]);
    await press(c.button);
    expect(gates()).toEqual([1, 0]);
    const { gains, meters, sources } = context();
    expect(gains[1]?.connect).toHaveBeenCalledWith(meters[1]);
    expect(sources[1]?.connect).toHaveBeenCalledExactlyOnceWith(gains[1]);
  });

  it.each(["Pause", "Stop"])(
    "falls to empty on %s, whatever is still in flight",
    async (button) => {
      show();
      await press("Play");
      post(0, 0.5, 0.25);
      await press(button);
      expect(reading("Drums")).toEqual(EMPTY);
      post(0, 0.5, 0.25);
      expect(reading("Drums")).toEqual(EMPTY);
    },
  );

  it("falls to empty when the stems run out", async () => {
    show();
    await press("Play");
    post(0, 0.5, 0.25);
    act(() => context().sources.forEach((s) => s.onended?.()));
    expect(reading("Drums")).toEqual(EMPTY);
  });

  it("keeps reading across a Raw/Prep switch", async () => {
    show();
    await press("Play");
    await act(async () => {
      const drums = screen.getByRole("radiogroup", { name: "Drums source" });
      fireEvent.click(within(drums).getByRole("radio", { name: "Raw" }));
    });
    const { gains, meters, sources } = context();
    expect(meters).toHaveLength(2);
    // The new source runs through the same gate, so the same meter hears it.
    expect(sources[2]?.connect).toHaveBeenCalledWith(gains[0]);
    post(0, 1, 1);
    expect(reading("Drums")[0]).toBe("peak 0 dB, RMS 0 dB");
  });

  it("loads the worklet once, as a file of its own that the CSP allows", async () => {
    show();
    await press("Play");
    await press("Pause");
    await press("Play");
    const { addModule } = context().audioWorklet;
    expect(addModule).toHaveBeenCalledTimes(1);
    // `default-src 'self'` (§8): neither a data: nor a blob: URL would load.
    expect(addModule).toHaveBeenCalledWith(
      expect.stringMatching(/^\/.*meter\.worklet.*\.js$/),
    );
  });

  it("plays without meters if the worklet cannot load", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal(
      "AudioContext",
      class extends FakeContext {
        override audioWorklet = {
          addModule: vi.fn(() => Promise.reject(new Error("CSP"))),
        };
      },
    );
    show();
    await press("Play");
    expect(context().meters).toHaveLength(0);
    expect(context().sources).toHaveLength(2);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(warn).toHaveBeenCalled();
    expect(reading("Drums")).toEqual(NO_READING);
    await press("Stop");
    expect(reading("Drums")).toEqual(EMPTY);
  });

  it("claims no silence for a meter whose processor failed", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    show();
    await press("Play");
    post(0, 0.5, 0.25);
    act(() => context().meters[0]?.onprocessorerror?.());
    expect(reading("Drums")).toEqual(NO_READING);
  });

  it("starts the audio without waiting for the worklet, and meters it when it arrives", async () => {
    let arrive: () => void = () => undefined;
    const module = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    vi.stubGlobal(
      "AudioContext",
      class extends FakeContext {
        override audioWorklet = { addModule: vi.fn(() => module) };
      },
    );
    show();
    await press("Play");
    const { sources } = context();
    expect(sources).toHaveLength(2);
    sources.forEach((s) => expect(s.start).toHaveBeenCalled());
    expect(context().meters).toHaveLength(0);

    await act(async () => arrive());
    expect(context().meters).toHaveLength(2);
    post(0, 1, 1);
    expect(reading("Drums")[0]).toBe("peak 0 dB, RMS 0 dB");
  });

  it("plays even if a meter node cannot be made", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal(
      "AudioContext",
      class extends FakeContext {
        constructor() {
          super();
          vi.stubGlobal(
            "AudioWorkletNode",
            vi.fn(function () {
              throw new Error("InvalidStateError");
            }),
          );
        }
      },
    );
    show();
    await press("Play");
    expect(context().sources).toHaveLength(2);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();
    expect(warn).toHaveBeenCalled();
  });

  it("tries a failed worklet load again on a later Play", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const addModule = vi
      .fn(() => Promise.resolve())
      .mockRejectedValueOnce(new Error("not yet"));
    vi.stubGlobal(
      "AudioContext",
      class extends FakeContext {
        override audioWorklet = { addModule };
      },
    );
    show();
    await press("Play");
    expect(context().meters).toHaveLength(0);
    await press("Pause");
    await press("Play");
    // The gates made while it was failing get their meters too.
    expect(context().meters).toHaveLength(2);
    context().gains.forEach((gain, i) => {
      expect(gain.connect).toHaveBeenCalledWith(context().meters[i]);
    });
  });
});
