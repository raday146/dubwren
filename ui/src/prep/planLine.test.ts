import { describe, expect, it } from "vitest";

import { planLine } from "./planLine";
import type { PrepPlan, PrepPreset } from "./types";

const DRUMS: PrepPreset = {
  id: "drum-replace-prep",
  version: "1.0.0",
  name: "Drum Replacement Prep",
  description: "",
  builtIn: true,
  separation: { model: "htdemucs", needs: ["drums"] },
  derive: [{ name: "no_drums", method: "minus" }],
  outputs: [
    {
      stem: "no_drums",
      role: "main",
      chain: [{ op: "highpass" }, { op: "saturate" }],
    },
    { stem: "drums", role: "guide", chain: [] },
  ],
};

const RAW: PrepPreset = {
  id: "raw",
  version: "1.0.0",
  name: "Raw Stems",
  description: "",
  builtIn: true,
  separation: { model: "htdemucs", needs: ["drums", "bass"] },
  outputs: [
    { stem: "drums", role: "main", chain: [] },
    { stem: "bass", role: "main", chain: [] },
  ],
};

function plan(over: Partial<PrepPlan> = {}): PrepPlan {
  return {
    separation: { action: "reuse", model: "htdemucs", stemsKey: "k" },
    derive: [{ name: "no_drums", method: "minus", cached: false }],
    outputs: [
      { stem: "no_drums", role: "main", cached: false },
      { stem: "drums", role: "guide", cached: false },
    ],
    presetHash: "ab",
    estimatedSec: 3,
    ...over,
  };
}

describe("planLine", () => {
  it("says what will run when the stems are reused", () => {
    expect(planLine(plan(), DRUMS, {})).toBe(
      "Reusing stems ✓ · derive Music · will process 1 stem",
    );
  });

  it("counts a pass-through copy as a copy, not as processing", () => {
    const raw = plan({
      derive: [],
      outputs: [
        { stem: "drums", role: "main", cached: false },
        { stem: "bass", role: "main", cached: false },
      ],
    });
    expect(planLine(raw, RAW, {})).toBe("Reusing stems ✓ · will copy 2 stems");
  });

  it("names the model and the stem count when it has to separate", () => {
    const run = plan({
      separation: {
        action: "run",
        model: "htdemucs_ft",
        stemCount: 4,
        stemsKey: null,
      },
    });
    expect(planLine(run, DRUMS, {})).toBe(
      "Will separate (4 stems, htdemucs_ft) · derive Music · will process 1 stem",
    );
  });

  it("says will re-separate when there are stems it cannot use", () => {
    const run = plan({
      separation: {
        action: "run",
        model: "htdemucs",
        stemCount: 4,
        stemsKey: null,
        current: { overlap: 0.25, shifts: 0 },
      },
    });
    expect(planLine(run, DRUMS, {})).toBe(
      "Will re-separate (4 stems, htdemucs) · derive Music · will process 1 stem",
    );
  });

  it("skips what is already cached", () => {
    const cached = plan({
      derive: [{ name: "no_drums", method: "minus", cached: true }],
      outputs: [
        { stem: "no_drums", role: "main", cached: true },
        { stem: "drums", role: "guide", cached: true },
      ],
    });
    expect(planLine(cached, DRUMS, {})).toBe(
      "Reusing stems ✓ · already prepared ✓",
    );
  });

  it("counts a step a boolean knob switches on", () => {
    const lofi: PrepPreset = {
      ...RAW,
      outputs: [
        {
          stem: "drums",
          role: "main",
          chain: [{ op: "lowpass", enabled: false }],
        },
        { stem: "bass", role: "main", chain: [{ op: "highpass" }] },
      ],
      params: {
        tape: {
          label: "Drum tape character",
          kind: "boolean",
          default: false,
          targets: [{ pointer: "/outputs/0/chain/0/enabled" }],
        },
      },
    };
    const p = plan({
      derive: [],
      outputs: [
        { stem: "drums", role: "main", cached: false },
        { stem: "bass", role: "main", cached: false },
      ],
    });
    expect(planLine(p, lofi, { tape: false })).toContain("process 1 stem");
    expect(planLine(p, lofi, { tape: true })).toContain("process 2 stems");
  });
});
