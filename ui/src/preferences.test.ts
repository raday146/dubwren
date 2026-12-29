import { afterEach, expect, it, vi } from "vitest";

import {
  lastScreen,
  setLastScreen,
  setShowsOpening,
  showsOpening,
} from "./preferences";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

it("shows the opening until it is turned off", () => {
  expect(showsOpening()).toBe(true);
  setShowsOpening(false);
  expect(showsOpening()).toBe(false);
  setShowsOpening(true);
  expect(showsOpening()).toBe(true);
});

it("remembers the last screen of each song, Split for a new one", () => {
  setLastScreen("a-1", "mix");
  expect(lastScreen("a-1")).toBe("mix");
  expect(lastScreen("b-2")).toBe("split");
  setLastScreen("b-2", "master");
  expect(lastScreen("b-2")).toBe("master");
  setLastScreen("a-1", "split");
  expect(lastScreen("a-1")).toBe("split");
});

it("falls back to the defaults when storage is refused", () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("refused");
  });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("refused");
  });
  setShowsOpening(false);
  setLastScreen("a-1", "mix");
  expect(showsOpening()).toBe(true);
  expect(lastScreen("a-1")).toBe("split");
});
