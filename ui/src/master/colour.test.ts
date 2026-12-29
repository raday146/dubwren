/** The numbers of the live preview that must be the engine's own (SPEC §4.7.2, §4.7.3). */
import { expect, it } from "vitest";

import { autoGainDb, consoleTolerance, dcBlocker, shape } from "./colour";
import { MASTER_PRESETS } from "./presets";

it("has the DC blocker's coefficients of the engine", () => {
  // `dubwren_engine.filters.dc_blocker(5)`, printed.
  const { feedforward, feedback } = dcBlocker(44_100);
  expect(feedforward[0]).toBeCloseTo(0.9996439371675712, 14);
  expect(feedforward[1]).toBeCloseTo(-0.9996439371675712, 14);
  expect(feedback).toEqual([1, expect.closeTo(-0.9992878743351422, 14)]);
});

it("draws the console of the engine", () => {
  // `dubwren_engine.mastering.console_tolerance`, printed.
  expect(consoleTolerance(1, 100)).toEqual({
    bellsDb: [
      0.06353697029408067, -0.24863213940989226, 0.013723519979976118,
    ].map((db) => expect.closeTo(db, 12) as number),
    cornerShift: -0.08,
  });
  expect(consoleTolerance(4_294_967_295, 30)).toEqual({
    bellsDb: [
      0.05946339211659506, -0.046578261489048596, 0.03234790172427893,
    ].map((db) => expect.closeTo(db, 12) as number),
    cornerShift: expect.closeTo(-0.024, 12) as number,
  });
});

it("keeps 0 and full scale where they are", () => {
  for (const type of ["tape", "tube"] as const) {
    const curve = shape({ type, driveDb: 5 });
    expect(curve(0)).toBe(0);
    expect(curve(1)).toBeCloseTo(1, 12);
  }
});

it("turns down what saturation makes louder, and only then", () => {
  const [vintage] = MASTER_PRESETS.vintage;
  if (!vintage) throw new Error("no Vintage");
  const { saturation } = vintage.settings;
  expect(autoGainDb(saturation, 0.1)).toBeLessThan(-1);
  expect(autoGainDb({ ...saturation, autoGain: false }, 0.1)).toBe(0);
  expect(autoGainDb({ ...saturation, enabled: false }, 0.1)).toBe(0);
  expect(autoGainDb(saturation, 0)).toBe(0);
});
