import { describe, expect, it } from "vitest";

import type { Section } from "../../../contracts/src/project";
import {
  addSection,
  moveSection,
  removeSection,
  renameSection,
  sectionRanges,
} from "./sections";

const s = (id: string, startSec: number, name = id): Section => ({
  id,
  name,
  startSec,
  color: "section.1",
});

describe("addSection", () => {
  it("adds at the playhead, in order, named after the usual parts of a song", () => {
    const one = addSection([], 12, "a");
    expect(one).toEqual([
      { id: "a", name: "Intro", startSec: 12, color: "section.1" },
    ]);
    const two = addSection(one, 4, "b");
    expect(two.map((x) => [x.id, x.name, x.color])).toEqual([
      ["b", "Verse", "section.2"],
      ["a", "Intro", "section.1"],
    ]);
  });

  it("names and colours go round once a song has used them all", () => {
    let all: Section[] = [];
    for (let i = 0; i < 7; i++) all = addSection(all, i * 10, String(i));
    expect(all[6]).toMatchObject({ name: "Intro", color: "section.1" });
  });

  it("does not stack a second section on the same spot", () => {
    const sections = [s("a", 12)];
    expect(addSection(sections, 12.0004, "b")).toBe(sections);
  });
});

describe("moveSection", () => {
  const sections = [s("a", 0), s("b", 10), s("c", 20)];

  it("moves one and keeps the list in time order", () => {
    const moved = moveSection(sections, "a", 15, 30);
    expect(moved.map((x) => [x.id, x.startSec])).toEqual([
      ["b", 10],
      ["a", 15],
      ["c", 20],
    ]);
  });

  it("stays inside the song", () => {
    expect(moveSection(sections, "b", -3, 30)[0]?.startSec).toBe(0);
    expect(moveSection(sections, "b", 99, 30).at(-1)?.startSec).toBe(30);
  });
});

describe("renameSection", () => {
  it("renames, trimmed, and refuses an empty name", () => {
    const sections = [s("a", 0, "Intro")];
    expect(renameSection(sections, "a", "  Drop  ")[0]?.name).toBe("Drop");
    expect(renameSection(sections, "a", "   ")).toBe(sections);
  });
});

describe("removeSection", () => {
  it("drops the one section and keeps the rest in order", () => {
    const sections = [s("a", 0), s("b", 5), s("c", 9)];
    expect(removeSection(sections, "b").map((x) => x.id)).toEqual(["a", "c"]);
    expect(removeSection(sections, "zzz")).toEqual(sections);
  });
});

describe("sectionRanges", () => {
  it("ends each section where the next begins, the last at the song's end", () => {
    const ranges = sectionRanges([s("a", 4), s("b", 10)], 30);
    expect(ranges.map((r) => [r.section.id, r.startSec, r.endSec])).toEqual([
      ["a", 4, 10],
      ["b", 10, 30],
    ]);
  });
});
