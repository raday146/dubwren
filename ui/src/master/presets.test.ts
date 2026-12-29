/** The sounds and their versions (SPEC §4.7.2). */
import { expect, it } from "vitest";

import type {
  MasterChain,
  MasterSettings,
} from "../../../contracts/src/project";
import {
  isChanged,
  isEarlier,
  NEVER_MASTERED,
  pick,
  MASTER_PRESETS,
  type MasterPresets,
  reset,
  stored,
} from "./presets";

/** Warm, retuned: the sounds as a later release would ship them. */
const RETUNED: MasterPresets = {
  ...MASTER_PRESETS,
  warm: [
    ...MASTER_PRESETS.warm,
    {
      version: "9.0.0",
      settings: {
        ...MASTER_PRESETS.warm.at(-1)?.settings,
        inputTrimDb: -1,
      } as MasterSettings,
    },
  ],
};

it("masters a song that never was with the newest Warm at -14 LUFS", () => {
  expect(NEVER_MASTERED).toEqual(pick("warm", -14));
  expect(NEVER_MASTERED.presetVersion).toBe("2.0.0");
});

/** A song as it was saved before the sounds were retuned. */
const OLD: MasterChain = {
  ...(MASTER_PRESETS.warm[0]?.settings as MasterSettings),
  presetId: "warm",
  presetVersion: "1.0.0",
  loudnessTarget: -16,
};

it("leaves a song with an earlier sound as it is until Reset, which takes the new one", () => {
  expect(isEarlier(OLD)).toBe(true);
  expect(isChanged(OLD)).toBe(false);
  expect(stored(OLD)).toEqual(OLD);
  expect(reset(OLD)).toEqual(pick("warm", -16));
  expect(isEarlier(reset(OLD))).toBe(false);
});

it("is not changed by shelves that are back at zero", () => {
  const flat = { lowDb: 0, lowHz: 200, highDb: 0, highHz: 5000 };
  expect(isChanged({ ...OLD, shelves: flat })).toBe(false);
  expect(isChanged({ ...OLD, shelves: { ...flat, highDb: -1 } })).toBe(true);
});

it("is changed once a setting is, and not by the loudness, which is not the sound's", () => {
  const vintage = pick("vintage", -14);
  expect(isChanged(vintage)).toBe(false);
  expect(isChanged({ ...vintage, loudnessTarget: null })).toBe(false);
  const warmer: MasterChain = {
    ...vintage,
    saturation: { ...vintage.saturation, driveDb: 6 },
  };
  expect(isChanged(warmer)).toBe(true);
  expect(reset({ ...warmer, loudnessTarget: -16 })).toEqual(
    pick("vintage", -16),
  );
});

it("compares a song with the version it started from after the sound is retuned", () => {
  const old = pick("warm", -14);
  expect(isChanged(old, RETUNED)).toBe(false);
  const edited = { ...old, inputTrimDb: 1 };
  expect(isChanged(edited, RETUNED)).toBe(true);
  expect(stored(edited, RETUNED)).toEqual(old);
  expect(reset(edited, RETUNED).presetVersion).toBe("9.0.0");
  // Picking the sound anew takes its newest version.
  expect(pick("warm", -14, RETUNED).presetVersion).toBe("9.0.0");
  expect(pick("warm", -14, RETUNED).inputTrimDb).toBe(-1);
});

it("does not depend on the order the settings are stored in", () => {
  const warm = pick("warm", -14);
  const reordered = Object.fromEntries(
    Object.entries(warm).reverse(),
  ) as MasterChain;
  expect(isChanged(reordered)).toBe(false);
});
