import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { contexts } from "./fakeAudio";
import { context, gates, press, row, stubAudio } from "./playbackHelpers";
import PrepTracks from "./PrepTracks";
import type { PrepTrack } from "./types";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke,
  convertFileSrc: (path: string) => `asset://${path}`,
}));

beforeEach(() => {
  invoke.mockReset();
  invoke.mockResolvedValue(undefined);
  stubAudio();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const TRACKS = [row("drums"), row("bass")];

function show(tracks: PrepTrack[] = TRACKS): ReturnType<typeof render> {
  return render(<PrepTracks projectId="loop-1a2b3c" tracks={tracks} />);
}

describe("transport", () => {
  it("has no per-stem Play buttons", () => {
    show();
    expect(screen.queryByRole("button", { name: /^Play ./ })).toBeNull();
    expect(screen.getByRole("button", { name: "Play" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Stop" })).toBeDisabled();
  });

  it("starts every stem, muted ones too, at one AudioContext time", async () => {
    show([row("drums", true), row("bass")]);
    await press("Play");
    const { sources } = context();
    expect(sources).toHaveLength(2);
    expect(sources[0]?.start.mock.calls[0]).toEqual([2.05, 0]);
    expect(sources[1]?.start.mock.calls[0]).toEqual([2.05, 0]);
    expect(contexts).toHaveLength(1);
    expect(gates()).toEqual([0, 1]);
  });

  it("asks for a 44.1 kHz context tuned for playback", async () => {
    show();
    await press("Play");
    // SPEC §4.4.1.
    expect(context().options).toEqual({
      sampleRate: 44_100,
      latencyHint: "playback",
    });
  });

  it("pauses, and resumes every stem from the paused position", async () => {
    show();
    await press("Play");
    context().currentTime = 5.05;
    await press("Pause");
    context()
      .sources.slice(0, 2)
      .forEach((s) => expect(s.stop).toHaveBeenCalled());

    context().currentTime = 20;
    await press("Play");
    const resumed = context().sources.slice(2);
    expect(resumed).toHaveLength(2);
    resumed.forEach((s) => {
      expect(s.start.mock.calls[0]?.[0]).toBeCloseTo(20.05);
      expect(s.start.mock.calls[0]?.[1]).toBeCloseTo(3);
    });
  });

  it("Stop goes back to the start", async () => {
    show();
    await press("Play");
    context().currentTime = 5;
    await press("Stop");
    await press("Play");
    expect(context().sources[2]?.start.mock.calls[0]?.[1]).toBe(0);
  });

  it("is stopped once every stem has ended", async () => {
    show();
    await press("Play");
    act(() => context().sources[0]?.onended?.());
    expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();
    act(() => context().sources[1]?.onended?.());
    expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop" })).toBeDisabled();
  });

  it("Stop while the stems are still loading starts nothing", async () => {
    show();
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Play" }));
    });
    await press("Stop");
    expect(context().sources).toHaveLength(0);
  });

  it("switching Raw/Prep during playback restarts all stems in place", async () => {
    show();
    await press("Play");
    context().currentTime = 6.05;
    await act(async () => {
      const drums = screen.getByRole("radiogroup", { name: "Drums source" });
      fireEvent.click(within(drums).getByRole("radio", { name: "Raw" }));
    });
    const { sources } = context();
    expect(sources).toHaveLength(4);
    // The old sources play on until the new ones take over.
    expect(sources[0]?.stop.mock.calls[0]?.[0]).toBeCloseTo(6.1);
    expect(sources[2]?.start.mock.calls[0]?.[0]).toBeCloseTo(6.1);
    expect(sources[2]?.start.mock.calls[0]?.[1]).toBeCloseTo(4.05);
    expect(fetch).toHaveBeenCalledWith(
      "asset:///p/drums.wav",
      expect.anything(),
    );
  });

  it("a stem that arrives during playback joins the transport", async () => {
    const view = show([row("drums")]);
    await press("Play");
    await act(async () => {
      view.rerender(<PrepTracks projectId="loop-1a2b3c" tracks={TRACKS} />);
    });
    const joined = context().sources.slice(1);
    expect(joined).toHaveLength(2);
    expect(joined[0]?.start.mock.calls[0]).toEqual(
      joined[1]?.start.mock.calls[0],
    );
    await press("Solo Bass");
    expect(gates()).toEqual([0, 1]);
  });

  it("a refused Raw/Prep switch goes back without undoing a later mute", async () => {
    let refuse: (reason: string) => void = () => undefined;
    invoke.mockReturnValue(
      new Promise((_, reject) => {
        refuse = reject;
      }),
    );
    show();
    await press("Play");
    const drums = screen.getByRole("radiogroup", { name: "Drums source" });
    await act(async () => {
      fireEvent.click(within(drums).getByRole("radio", { name: "Raw" }));
    });
    await press("Mute Bass");
    await act(async () => {
      refuse("nope");
    });
    expect(context().sources).toHaveLength(6);
    expect(gates()).toEqual([1, 0]);
  });

  it("pauses in place when a swapped file cannot be loaded", async () => {
    show();
    await press("Play");
    vi.mocked(fetch).mockRejectedValue(new Error("bad file"));
    context().currentTime = 6.05;
    const drums = screen.getByRole("radiogroup", { name: "Drums source" });
    await act(async () => {
      fireEvent.click(within(drums).getByRole("radio", { name: "Raw" }));
    });
    expect(screen.getByRole("alert")).toHaveTextContent("bad file");
    expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
  });

  it("offers to play again after a failed start", async () => {
    show();
    // The files are asked for only after the click.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Play" }));
      vi.mocked(fetch).mockRejectedValueOnce(new Error("bad file"));
    });
    expect(screen.getByRole("alert")).toHaveTextContent("bad file");
    expect(
      screen.getByRole("button", { name: "Copy diagnostics" }),
    ).toBeInTheDocument();
    await press("Try again");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();
  });

  it("says nothing about a load that Stop had already abandoned", async () => {
    show();
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "Play" }));
    });
    vi.mocked(fetch).mockRejectedValue(new Error("bad file"));
    await press("Stop");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("releases the audio context when the tracks go away", async () => {
    const { unmount } = show();
    await press("Play");
    await act(async () => {
      unmount();
    });
    expect(context().close).toHaveBeenCalled();
  });
});

describe("mute and solo", () => {
  // Expected gates from SPEC §4.4.3: any solo wins, otherwise mute decides. A click solos
  // one stem, ⌘-click adds to or removes from the solo set. A stem is never soloed and
  // muted at once: each button clears the other on its stem.
  const STEMS = [...TRACKS, row("vocals")];
  it.each([
    { press: [], gate: [1, 1, 1] },
    { press: ["Mute Drums"], gate: [0, 1, 1] },
    { press: ["Mute Drums", "Mute Drums"], gate: [1, 1, 1] },
    { press: ["Mute Drums", "Mute Bass"], gate: [0, 0, 1] },
    // click
    { press: ["Solo Drums"], gate: [1, 0, 0] },
    { press: ["Solo Drums", "Solo Bass"], gate: [0, 1, 0] },
    { press: ["Mute Drums", "Solo Drums"], gate: [1, 0, 0] },
    { press: ["Mute Drums", "Solo Bass"], gate: [0, 1, 0] },
    { press: ["Mute Bass", "Solo Drums"], gate: [1, 0, 0] },
    // Solo clears the stem's mute, Mute clears its solo
    { press: ["Mute Drums", "Solo Drums", "Solo Drums"], gate: [1, 1, 1] },
    { press: ["Solo Drums", "Mute Drums"], gate: [0, 1, 1] },
    { press: ["Solo Drums", "Mute Drums", "Mute Drums"], gate: [1, 1, 1] },
    { press: ["Solo Drums", "⌘Solo Bass", "Mute Drums"], gate: [0, 1, 0] },
    { press: ["Mute Drums", "⌘Solo Bass", "⌘Solo Drums"], gate: [1, 1, 0] },
    { press: ["Mute Drums", "⌘Solo Drums", "⌘Solo Drums"], gate: [1, 1, 1] },
    // ⌘-click
    { press: ["Solo Drums", "⌘Solo Bass"], gate: [1, 1, 0] },
    { press: ["⌘Solo Drums", "⌘Solo Bass"], gate: [1, 1, 0] },
    { press: ["Solo Drums", "⌘Solo Bass", "⌘Solo Drums"], gate: [0, 1, 0] },
    { press: ["Mute Bass", "Solo Drums", "⌘Solo Bass"], gate: [1, 1, 0] },
    // toggle off, and a click on one of several
    { press: ["Solo Drums", "Solo Drums"], gate: [1, 1, 1] },
    { press: ["⌘Solo Drums", "⌘Solo Drums"], gate: [1, 1, 1] },
    { press: ["Mute Bass", "Solo Drums", "Solo Drums"], gate: [1, 0, 1] },
    { press: ["Solo Drums", "⌘Solo Bass", "Solo Bass"], gate: [0, 1, 0] },
  ])("$press → $gate, during playback and set while stopped", async (c) => {
    const during = show(STEMS);
    await press("Play");
    for (const name of c.press) await press(name);
    expect(gates()).toEqual(c.gate);
    for (const stem of ["Drums", "Bass", "Vocals"]) {
      const on = (button: string): boolean =>
        screen
          .getByRole("button", { name: `${button} ${stem}` })
          .getAttribute("aria-pressed") === "true";
      expect(on("Solo") && on("Mute"), `${stem} soloed and muted`).toBe(false);
    }
    during.unmount();

    contexts.length = 0;
    show(STEMS);
    for (const name of c.press) await press(name);
    await press("Play");
    expect(gates()).toEqual(c.gate);
  });

  it("schedules a solo change at once, at least 85% applied within 20 ms", async () => {
    show();
    await press("Play");
    context().currentTime = 5;
    await press("Solo Drums");
    const [target, startTime, timeConstant] = context().gains[1]?.gain
      .setTargetAtTime.mock.lastCall as [number, number, number];
    expect([target, startTime]).toEqual([0, 5]);
    expect(1 - Math.exp(-0.02 / timeConstant)).toBeGreaterThanOrEqual(0.85);
  });

  describe("Space (§5.5)", () => {
    const space = async (
      target: Element = document.body,
      init: KeyboardEventInit = {},
    ): Promise<boolean> => {
      let allowed = true;
      await act(async () => {
        allowed = fireEvent.keyDown(target, { code: "Space", ...init });
      });
      return allowed;
    };
    const playing = (): boolean =>
      screen.queryByRole("button", { name: "Pause" }) !== null;

    it("plays and pauses, without scrolling the page", async () => {
      show();
      expect(await space()).toBe(false);
      expect(playing()).toBe(true);
      await space();
      expect(playing()).toBe(false);
    });

    // WebKit does not focus a clicked button, so a focused control was reached by keyboard.
    it("is left to focused controls, held keys and shortcuts", async () => {
      show();
      for (const control of [
        screen.getByRole("button", { name: "Play" }),
        screen.getByRole("button", { name: "Solo Drums" }),
        screen.getByRole("button", { name: "Mute Bass" }),
        screen.getAllByRole("radio")[0],
      ]) {
        expect(await space(control)).toBe(true);
      }
      expect(await space(document.body, { repeat: true })).toBe(true);
      expect(await space(document.body, { metaKey: true })).toBe(true);
      expect(playing()).toBe(false);
    });

    it("does not play behind an open dialog, wherever the focus fell", async () => {
      render(
        <>
          <PrepTracks projectId="loop-1a2b3c" tracks={TRACKS} />
          <div role="dialog">Export stems</div>
        </>,
      );
      expect(await space()).toBe(true);
      expect(playing()).toBe(false);
    });

    it("is not held up by a dialog on a hidden screen", async () => {
      render(
        <>
          <PrepTracks projectId="loop-1a2b3c" tracks={TRACKS} />
          <div hidden>
            <div role="dialog">Export stems</div>
          </div>
        </>,
      );
      await space();
      expect(playing()).toBe(true);
    });

    it("is ignored by a screen that is not showing", async () => {
      render(
        <PrepTracks projectId="loop-1a2b3c" tracks={TRACKS} active={false} />,
      );
      expect(await space()).toBe(true);
      expect(playing()).toBe(false);
    });
  });

  describe("rows that cannot be heard", () => {
    const item = (name: string): HTMLElement =>
      screen.getByRole("listitem", { name });

    it("marks a muted stem, in words too", async () => {
      show();
      await press("Mute Drums");
      expect(item("Drums")).toHaveAttribute("data-silent");
      expect(item("Drums")).toHaveTextContent("Muted");
      expect(item("Bass")).not.toHaveAttribute("data-silent");
    });

    it("marks the stems another stem's solo silences", async () => {
      show();
      await press("Solo Drums");
      expect(item("Bass")).toHaveAttribute("data-silent");
      expect(item("Bass")).toHaveTextContent("Silenced by solo");
      expect(item("Drums")).not.toHaveAttribute("data-silent");
      await press("Solo Drums");
      expect(item("Bass")).not.toHaveAttribute("data-silent");
    });

    it("no longer calls a muted stem muted once it is soloed", async () => {
      show();
      await press("Mute Drums");
      await press("Solo Drums");
      expect(item("Drums")).not.toHaveAttribute("data-silent");
      expect(item("Drums")).not.toHaveTextContent(/muted|silenced/i);
    });
  });

  it("shows Solo and Mute as pressed buttons, and Raw/Prep as a choice", async () => {
    show([row("drums", true)]);
    const pressed = (name: string): string | null =>
      screen.getByRole("button", { name }).getAttribute("aria-pressed");
    expect(screen.getByRole("radio", { name: "Prep" })).toBeChecked();
    expect(screen.queryByRole("button", { name: /^(Raw|Prep)$/ })).toBeNull();
    expect(pressed("Mute Drums")).toBe("true");
    expect(pressed("Solo Drums")).toBe("false");
    await press("Mute Drums");
    await press("Solo Drums");
    expect(pressed("Mute Drums")).toBe("false");
    expect(pressed("Solo Drums")).toBe("true");
  });
});

describe("stem row keys (§5.5)", () => {
  const item = (name: string): HTMLElement =>
    screen.getByRole("listitem", { name });

  it("lets a row take focus, from the keyboard and from a click", () => {
    show();
    // In the tab order, so the keyboard reaches it.
    expect(item("Drums").tabIndex).toBe(0);
    // WebKit focuses nothing on a click of a button, so the row takes it itself.
    fireEvent.click(screen.getByRole("button", { name: "Solo Bass" }), {
      detail: 1,
    });
    expect(item("Bass")).toHaveFocus();
  });

  it("leaves the focus on a button that was pressed from the keyboard", () => {
    show();
    const solo = screen.getByRole("button", { name: "Solo Bass" });
    solo.focus();
    fireEvent.click(solo, { detail: 0 });
    expect(solo).toHaveFocus();
  });

  const key = async (
    target: Element,
    init: KeyboardEventInit,
  ): Promise<boolean> => {
    let allowed = true;
    await act(async () => {
      allowed = fireEvent.keyDown(target, init);
    });
    return allowed;
  };
  const M = { key: "m", code: "KeyM" };
  const S = { key: "s", code: "KeyS" };
  const pressed = (name: string): string | null =>
    screen.getByRole("button", { name }).getAttribute("aria-pressed");

  it("M mutes and unmutes the focused stem only", async () => {
    show();
    await press("Play");
    expect(await key(item("Bass"), M)).toBe(false);
    expect(gates()).toEqual([1, 0]);
    await key(item("Bass"), M);
    expect(gates()).toEqual([1, 1]);
  });

  // As a plain click on Solo does, with the rule between Solo and Mute.
  it("S solos the focused stem alone, and again clears it", async () => {
    show();
    await press("Play");
    await press("Solo Drums");
    expect(await key(item("Bass"), S)).toBe(false);
    expect(gates()).toEqual([0, 1]);
    await key(item("Bass"), S);
    expect(gates()).toEqual([1, 1]);
  });

  it("M and S clear each other on the focused stem", async () => {
    show();
    await press("Play");
    await key(item("Bass"), M);
    await key(item("Bass"), S);
    expect(pressed("Mute Bass")).toBe("false");
    expect(gates()).toEqual([0, 1]);
    await key(item("Bass"), M);
    expect(pressed("Solo Bass")).toBe("false");
    expect(gates()).toEqual([1, 0]);
  });

  it("Enter returns a playing transport to the start, still playing", async () => {
    show();
    await press("Play");
    context().currentTime = 6;
    expect(await key(document.body, { key: "Enter" })).toBe(false);
    const restarted = context().sources.slice(2);
    expect(restarted.map((source) => source.start.mock.calls[0]?.[1])).toEqual([
      0, 0,
    ]);
    expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();
  });

  it("Enter returns a paused transport to the start, without playing", async () => {
    show();
    await press("Play");
    context().currentTime = 6;
    await press("Pause");
    await key(item("Bass"), { key: "Enter" });
    expect(context().sources).toHaveLength(2);
    await press("Play");
    expect(context().sources[2]?.start.mock.calls[0]?.[1]).toBe(0);
  });

  it("Enter on a focused control is left to the control", async () => {
    show();
    await press("Play");
    for (const control of [
      screen.getByRole("button", { name: "Solo Drums" }),
      screen.getByRole("button", { name: "Stop" }),
      screen.getAllByRole("radio")[0] as HTMLElement,
    ]) {
      expect(await key(control, { key: "Enter" })).toBe(true);
    }
    expect(context().sources).toHaveLength(2);
  });

  const ENTER = { key: "Enter" };
  /** Whether nothing took the key: not swallowed, nothing muted, soloed or restarted. */
  const ignored = async (
    target: Element,
    extra: KeyboardEventInit = {},
  ): Promise<void> => {
    const sources = context().sources.length;
    for (const init of [M, S, ENTER]) {
      expect(await key(target, { ...init, ...extra })).toBe(true);
    }
    expect(gates()).toEqual([1, 1]);
    expect(context().sources).toHaveLength(sources);
  };

  it.each(["metaKey", "ctrlKey", "altKey", "shiftKey", "repeat"])(
    "does nothing with %s",
    async (modifier) => {
      show();
      await press("Play");
      await ignored(item("Bass"), { [modifier]: true });
    },
  );

  it("does nothing while typing in a field", async () => {
    render(
      <>
        <PrepTracks projectId="loop-1a2b3c" tracks={TRACKS} />
        <input type="text" aria-label="Names" />
      </>,
    );
    await press("Play");
    await ignored(screen.getByRole("textbox", { name: "Names" }));
  });

  it.each(["dialog", "alertdialog"])(
    "does nothing while a %s is open",
    async (role) => {
      render(
        <>
          <PrepTracks projectId="loop-1a2b3c" tracks={TRACKS} />
          <div role={role}>Export stems</div>
        </>,
      );
      await press("Play");
      await ignored(item("Bass"));
    },
  );

  it("does nothing on a screen that is not showing", async () => {
    render(
      <PrepTracks projectId="loop-1a2b3c" tracks={TRACKS} active={false} />,
    );
    expect(await key(item("Bass"), M)).toBe(true);
    expect(await key(item("Bass"), S)).toBe(true);
    expect(await key(document.body, ENTER)).toBe(true);
    expect(pressed("Mute Bass")).toBe("false");
    expect(pressed("Solo Bass")).toBe("false");
  });

  it("M and S do nothing when no stem is focused", async () => {
    show();
    await press("Play");
    expect(await key(document.body, M)).toBe(true);
    expect(await key(document.body, S)).toBe(true);
    expect(gates()).toEqual([1, 1]);
  });

  // AZERTY has M where QWERTY has ;, and a Hebrew layout types no Latin letter at all.
  it.each([
    { key: "m", code: "Semicolon" },
    { key: "M", code: "KeyM" },
    { key: "צ", code: "KeyM" },
  ])("$key on $code is M", async (init) => {
    show();
    await press("Play");
    await key(item("Bass"), init);
    expect(gates()).toEqual([1, 0]);
  });
});
