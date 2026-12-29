/** What "Is it ready?" says (SPEC §4.7.7): plain words, the value, and what to do next. */
import { describe, expect, it } from "vitest";

import { groupsOf, type Check, type MixCheckResult } from "./checks";

const good: Check[] = [
  {
    id: "loudness",
    measured: "master",
    status: "pass",
    values: [
      { name: "lufsI", value: -14.02, unit: "LUFS" },
      { name: "truePeakDbtp", value: -1.05, unit: "dBTP" },
    ],
  },
  {
    id: "stereo-phase",
    measured: "master",
    status: "pass",
    values: [
      { name: "mean", value: 0.93, unit: "" },
      { name: "worst", value: 0.41, unit: "" },
    ],
  },
  {
    id: "mono-low-end",
    measured: "master",
    status: "pass",
    values: [{ name: "lossDb", value: 0.01, unit: "dB" }],
  },
  {
    id: "loop-timing",
    measured: "mix",
    status: "pass",
    values: [{ name: "lagMs", value: 1.24, unit: "ms" }],
  },
  {
    id: "loop-phase",
    measured: "mix",
    status: "pass",
    values: [{ name: "correlation", value: 0.96, unit: "" }],
  },
  {
    id: "clipping",
    measured: "master",
    status: "pass",
    values: [{ name: "overs", value: 0, unit: "count" }],
  },
];

const rows = (
  patch: Partial<Check> & { id?: Check["id"] } = {},
  target = -14,
) =>
  groupsOf(
    {
      renderId: "r",
      checks: good.map((c) => (c.id === patch.id ? { ...c, ...patch } : c)),
    } as MixCheckResult,
    target as -14,
  ).flatMap((g) => g.rows);
const row = (id: string, ...args: Parameters<typeof rows>) => {
  const found = rows(...args).find((r) => r.id === id);
  if (!found) throw new Error(`no ${id}`);
  return found;
};

describe("groupsOf", () => {
  it("says which results are about the mastered song and which about the mix", () => {
    const groups = groupsOf({ renderId: "r", checks: good }, -14);
    expect(groups.map((g) => [g.title, g.rows.map((r) => r.text)])).toEqual([
      [
        "The mastered song",
        [
          "Loudness is on target",
          "Peaks are safe",
          "No clipping",
          "Nothing gets lost in mono",
          "Low end is solid in mono",
        ],
      ],
      ["Your mix", ["New drums are in time", "New drums are in phase"]],
    ]);
    expect(groups.flatMap((g) => g.rows.map((r) => r.value))).toEqual([
      "−14.0 LUFS",
      "−1.1 dBTP",
      "0 overs",
      "correlation 0.41 at worst",
      "0.0 dB lost",
      "1.2 ms off",
      "correlation 0.96",
    ]);
  });

  it("has nothing about the mix in a song without new drums", () => {
    const checks = good.filter((c) => c.measured === "master");
    expect(groupsOf({ renderId: "r", checks }, -14)).toHaveLength(1);
  });

  it("tells a song that is quieter than its target from one with high peaks", () => {
    const values = [
      { name: "lufsI", value: -17.79, unit: "LUFS" },
      { name: "truePeakDbtp", value: -1.05, unit: "dBTP" },
    ];
    const quiet = { id: "loudness", status: "warning", values } as const;
    expect(row("loudness", { ...quiet, reasons: ["quiet"] })).toMatchObject({
      status: "warning",
      text: "Quieter than your target",
      value: "−17.8 LUFS, target −14",
      next: "Look for a track left on Solo in Mix, or choose a lower target.",
      action: "mix",
    });
    expect(row("peak", { ...quiet, reasons: ["quiet"] }).status).toBe("pass");
    const peak = { ...quiet, reasons: ["peak" as const] };
    expect(row("loudness", peak).status).toBe("pass");
    expect(row("peak", peak)).toMatchObject({
      status: "warning",
      text: "Peaks are too high",
    });
  });

  it("says how much the limiter turns the song down, when it does", () => {
    const loudness = (reduction: number | null) =>
      row("peak", {
        id: "loudness",
        values: [
          { name: "lufsI", value: -14, unit: "LUFS" },
          { name: "truePeakDbtp", value: -1.05, unit: "dBTP" },
          { name: "reductionDb", value: reduction, unit: "dB" },
        ],
      }).note;
    expect(loudness(3.84)).toBe(
      "The limiter turns the loudest moments down by up to 3.8 dB.",
    );
    expect([loudness(0), loudness(0.04), loudness(null)]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("does not call a loudness that is left as it is on target", () => {
    const { text } = row("loudness", {}, null as never);
    expect(text).toBe("Loudness is left as it is");
  });

  it("takes the user to where the stereo falls apart, in mono", () => {
    const patch = {
      id: "stereo-phase",
      status: "warning",
      ranges: [
        [5.7, 6.2],
        [7.3, 8.3],
      ] as [number, number][],
      values: [
        { name: "mean", value: 0.93, unit: "" },
        { name: "worst", value: -0.122, unit: "" },
      ],
    } as const;
    expect(row("stereo-phase", patch as never)).toMatchObject({
      status: "warning",
      text: "Some sounds get quieter in mono",
      value: "correlation −0.12 at worst",
      action: "mono",
      atSec: 5.7,
    });
  });

  it("warns of a song that is very wide all through (§4.7.2)", () => {
    const values = [
      { name: "mean", value: 0.29, unit: "" },
      { name: "worst", value: 0.02, unit: "" },
    ];
    expect(row("stereo-phase", { id: "stereo-phase", values }).status).toBe(
      "warning",
    );
  });

  it.each([
    ["mono-low-end", "The low end gets weaker in mono", "mono"],
    ["clipping", "The song clips", "listen"],
    ["loop-timing", "New drums are out of time", "mix"],
    ["loop-phase", "New drums take low end away", "mix"],
  ] as const)("says what to do next about %s", (id, text, action) => {
    const found = row(id, { id, status: "warning", ranges: [[3, 4]] });
    expect(found).toMatchObject({ status: "warning", text, action });
    expect(found.next).toMatch(/\.$/);
  });

  it("does not judge a loop it cannot compare, and gives no number", () => {
    for (const id of ["loop-timing", "loop-phase"] as const) {
      const found = row(id, { id, status: "unsure" });
      expect(found.text).toMatch(/\? Can't tell, trust your ear$/);
      expect(found.value).toBeUndefined();
      expect(found.action).toBeUndefined();
    }
  });

  it("only gives the numbers of a loop that was placed by hand", () => {
    const timing = row("loop-timing", { id: "loop-timing", status: "info" });
    expect(timing).toMatchObject({
      text: "New drums are where you placed them",
      value: "1.2 ms off",
    });
    expect(timing).not.toHaveProperty("action");
    const phase = row("loop-phase", { id: "loop-phase", status: "info" });
    expect(phase.value).toBe("correlation 0.96");
    expect(phase).not.toHaveProperty("action");
  });

  it("says so when there is nothing to measure", () => {
    const silent = [
      { name: "lufsI", value: null, unit: "LUFS" },
      { name: "truePeakDbtp", value: null, unit: "dBTP" },
    ];
    expect(row("loudness", { id: "loudness", values: silent })).toMatchObject({
      text: "Nothing to measure: the song is silent",
      value: undefined,
    });
  });
});
