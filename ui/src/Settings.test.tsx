import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import { APP_NAME, APP_VERSION } from "./appName";
import { showsOpening } from "./preferences";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: () => Promise.resolve(() => undefined),
  }),
}));

afterEach(() => {
  localStorage.clear();
});

async function openSettings(
  hello: () => Promise<unknown> = () => Promise.resolve({ version: "0.0.0" }),
): Promise<void> {
  invoke.mockImplementation((command: string) =>
    command === "engine_hello" ? hello() : Promise.resolve([]),
  );
  await act(async () => {
    render(<App />);
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
  });
}

/** The card a heading stands in. */
function card(name: string): HTMLElement {
  return screen.getByRole("region", { name });
}

describe("Settings ▸ Appearance", () => {
  it("turns the opening animation off, and remembers it", async () => {
    await openSettings();
    const box = screen.getByRole("checkbox", {
      name: "Show the opening animation",
    });
    expect(box).toBeChecked();
    fireEvent.click(box);
    expect(box).not.toBeChecked();
    expect(showsOpening()).toBe(false);
  });

  it("goes back to the Library", async () => {
    await openSettings();
    fireEvent.click(screen.getByRole("button", { name: "← Library" }));
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
      APP_NAME,
    );
  });

  it("has only settings that exist", async () => {
    await openSettings();
    expect(screen.queryByText(/Storage|Theme|Free up space/)).toBeNull();
    expect(screen.queryByText(/separation engine/i)).toBeNull();
  });
});

describe("the bottom of Settings", () => {
  it("has the app's version and the audio engine's", async () => {
    await openSettings(() => Promise.resolve({ version: "1.2.3" }));
    expect(
      await screen.findByText(
        `${APP_NAME} ${APP_VERSION} · Audio engine 1.2.3`,
      ),
    ).toBeInTheDocument();
  });

  it("says the audio engine is unavailable when that call fails", async () => {
    await openSettings(() => Promise.reject("engine crashed"));
    expect(
      await screen.findByText(/Audio engine unavailable/),
    ).toBeInTheDocument();
  });

  it("has the licenses on the same page", async () => {
    await openSettings();
    expect(card("Licenses")).toBeInTheDocument();
  });
});
