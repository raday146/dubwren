import { act, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import App from "./App";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn((command: string) =>
    Promise.resolve(command === "engine_hello" ? { version: "1.2.3" } : []),
  ),
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: () => Promise.resolve(() => undefined),
  }),
}));

describe("App", () => {
  it("opens straight on the Library, with nothing to set up or agree to", () => {
    render(<App />);

    expect(screen.getByTestId("studio")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.queryByText(/install|download/i)).toBeNull();
  });

  it("keeps the engine version off every screen but Settings", async () => {
    await act(async () => {
      render(<App />);
    });
    expect(screen.queryByText(/engine v/i)).toBeNull();
  });
});
