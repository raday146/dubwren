import { act, cleanup, fireEvent, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import { useProjectDocument } from "./useProjectDocument";

const DOC = {
  schemaVersion: 7,
  id: "p",
  view: { showLoudnessLane: false },
  updatedAt: "r0",
};

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  invoke.mockReset();
});

async function mounted() {
  invoke.mockImplementation((command: string) =>
    Promise.resolve(
      command === "project_open" ? DOC : { saved: true, updatedAt: "r1" },
    ),
  );
  const hook = renderHook(() => useProjectDocument("p"));
  await act(() => Promise.resolve());
  const lane = (): boolean | undefined =>
    hook.result.current.doc?.view.showLoudnessLane;
  act(() => {
    hook.result.current.edit((doc) => ({
      ...doc,
      view: { ...doc.view, showLoudnessLane: true },
    }));
  });
  return { hook, lane };
}

it("opens the project, undoes with ⌘Z and redoes with ⇧⌘Z", async () => {
  const { lane } = await mounted();
  expect(invoke).toHaveBeenCalledWith("project_open", { projectId: "p" });

  fireEvent.keyDown(window, { key: "z", code: "KeyZ", metaKey: true });
  expect(lane()).toBe(false);
  fireEvent.keyDown(window, {
    key: "Z",
    code: "KeyZ",
    metaKey: true,
    shiftKey: true,
  });
  expect(lane()).toBe(true);
  // A layout with no Latin letters goes by the key's place.
  fireEvent.keyDown(window, { key: "ז", code: "KeyZ", metaKey: true });
  expect(lane()).toBe(false);
});

it("leaves ⌘Z to a text field and to an open dialog", async () => {
  const { lane } = await mounted();
  const field = document.body.appendChild(document.createElement("input"));
  fireEvent.keyDown(field, { key: "z", metaKey: true });
  expect(lane()).toBe(true);

  const dialog = document.body.appendChild(document.createElement("div"));
  dialog.setAttribute("role", "dialog");
  fireEvent.keyDown(window, { key: "z", metaKey: true });
  expect(lane()).toBe(true);
});

it("saves what is left when the screen goes away", async () => {
  const { hook } = await mounted();
  hook.unmount();
  expect(invoke).toHaveBeenCalledWith("project_save", {
    doc: expect.objectContaining({
      view: { showLoudnessLane: true },
    }) as object,
  });
});
