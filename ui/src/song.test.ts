import { expect, it } from "vitest";

import { formatSaved } from "./format";
import { nameSongs, songState } from "./song";

it.each([
  [null, false, false, "Not split yet"],
  [4, false, false, "Split into 4 stems"],
  [6, false, false, "Split into 6 stems"],
  [4, true, false, "Drums out, waiting for your loop"],
  [4, true, true, "New drums in, ready to mix"],
])(
  "stems %s, guide %s, loop %s: %s",
  (stemCount, hasGuide, hasDrumLoop, text) => {
    expect(songState({ stemCount, hasGuide, hasDrumLoop }).text).toBe(text);
  },
);

it("numbers songs with the same name by age, the oldest without a number", () => {
  const names = nameSongs([
    { projectDir: "/c", name: "9 AM", importedAt: 3 },
    { projectDir: "/a", name: "9 AM", importedAt: 1 },
    { projectDir: "/x", name: "Rain", importedAt: 4 },
    { projectDir: "/b", name: "9 AM", importedAt: 2 },
  ]);
  expect(Object.fromEntries(names)).toEqual({
    "/a": "9 AM",
    "/b": "9 AM (2)",
    "/c": "9 AM (3)",
    "/x": "Rain",
  });
});

it("never gives two songs one name, and keeps the numbers when the order changes", () => {
  const songs = [
    { projectDir: "/a", name: "9 AM", importedAt: 0 },
    { projectDir: "/b", name: "9 AM", importedAt: 0 },
    { projectDir: "/c", name: "9 AM (2)", importedAt: 9 },
  ];
  const named = { "/a": "9 AM", "/b": "9 AM (3)", "/c": "9 AM (2)" };
  expect(Object.fromEntries(nameSongs(songs))).toEqual(named);
  expect(Object.fromEntries(nameSongs([...songs].reverse()))).toEqual(named);
});

it("says when a song was saved: the time today, else the day, with another year", () => {
  const now = new Date(2026, 11, 24, 20, 0).getTime();
  const at = (...date: [number, number, number, number, number]): string =>
    formatSaved(new Date(...date).getTime(), now);
  expect(at(2026, 11, 24, 0, 5)).toBe("Last saved today, 00:05");
  expect(at(2026, 11, 23, 18, 40)).toBe("Last saved Dec 23");
  expect(at(2025, 11, 24, 18, 40)).toBe("Last saved Dec 24, 2025");
});
