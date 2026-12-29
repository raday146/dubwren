/** The opening animation (SPEC §5.3): a cold start's only, and never in the way. */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import { setShowsOpening } from "./preferences";
import { OPENING_MS } from "./Sky";
import css from "./theme.css?raw";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(() => Promise.resolve(null)),
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: () => Promise.resolve(() => undefined),
  }),
}));

async function start(): Promise<void> {
  await act(async () => {
    render(<App />);
  });
}

const opening = (): HTMLElement | null => screen.queryByTestId("opening");

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("the opening", () => {
  it("plays at the start, is over in 700 ms, and does not come back", async () => {
    await start();
    expect(opening()).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(700);
    });
    expect(opening()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByRole("button", { name: "← Library" }));
    expect(opening()).toBeNull();
  });

  it("covers a Library that already works, and says nothing itself", async () => {
    await start();
    expect(opening()).toHaveAttribute("aria-hidden", "true");
    expect(opening()).toHaveAttribute("inert");
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
      "Settings",
    );
  });

  it("stays away with reduced motion", async () => {
    vi.spyOn(window, "matchMedia").mockReturnValue({
      matches: true,
    } as MediaQueryList);
    await start();
    expect(opening()).toBeNull();
    expect(window.matchMedia).toHaveBeenCalledWith(
      "(prefers-reduced-motion: reduce)",
    );
  });

  it("stays away when it is turned off in Settings", async () => {
    setShowsOpening(false);
    await start();
    expect(opening()).toBeNull();
  });

  it("animates for as long as it is mounted, and lets clicks through", () => {
    const times = [
      ...css.matchAll(/animation: (?:sky-shrinks|logo-settles) (\d+)ms/g),
    ].map(([, ms]) => Number(ms));
    expect(times).toEqual([OPENING_MS, OPENING_MS]);
    expect(css).toMatch(/\.opening \{[^}]*pointer-events: none;/);
  });
});
