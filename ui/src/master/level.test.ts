/** How loud the two sides of the compare play (SPEC §4.7.3). */
import { expect, it } from "vitest";

import type {
  MasterChain,
  ProjectDocument,
} from "../../../contracts/src/project";
import { Listener, liveGainDb, matched, mixLoudness, soundOf } from "./level";
import { NEVER_MASTERED, pick } from "./presets";

it("plays both as loud as the quieter one, never louder than it is", () => {
  expect(matched(6)).toEqual({ mix: 0, mastered: -6 });
  expect(matched(-4)).toEqual({ mix: -4, mastered: 0 });
});

it("judges a level from half a second on, and not by the pauses", () => {
  const ear = new Listener();
  for (let i = 0; i < 10; i++) ear.add(0.1);
  expect(ear.level()).toBeNull();
  for (let i = 0; i < 10; i++) ear.add(0.1);
  for (let i = 0; i < 100; i++) ear.add(0);
  expect(ear.level()).toBeCloseTo(-20, 6);
  ear.clear();
  expect(ear.level()).toBeNull();
});

it("takes a measured loudness before what was heard", () => {
  expect(mixLoudness(-12.3, -30, -10)).toBe(-12.3);
  expect(mixLoudness(null, -20, null)).toBeGreaterThan(-20);
});

it("never takes the mix to be quieter than its source", () => {
  // A quiet opening, and the first half second, say nothing against the whole song.
  expect(mixLoudness(null, -30, -15)).toBe(-15);
  expect(mixLoudness(null, null, -23)).toBe(-23);
  // A louder mix than the source is believed.
  expect(mixLoudness(null, -10, -15)).toBeGreaterThan(-15);
});

it("brings the live preview to the target, and leaves As it is alone", () => {
  const plain = pick("safe", -14);
  plain.saturation = { ...plain.saturation, enabled: false };
  expect(liveGainDb(plain, -20)).toBe(6);
  expect(liveGainDb({ ...plain, inputTrimDb: 2 }, -20)).toBe(4);
  expect(liveGainDb({ ...plain, loudnessTarget: null }, -20)).toBe(0);
});

it("tells one sound from another, and not a name, a colour or a sound's name", () => {
  const track = { id: "a", name: "A", color: "red", faderDb: 0 };
  const doc = (patch: object): ProjectDocument =>
    ({ tracks: [{ ...track, ...patch }], hybridBus: null }) as never;
  const was = soundOf(doc({}), NEVER_MASTERED);
  expect(soundOf(doc({ name: "B", color: "blue" }), NEVER_MASTERED)).toBe(was);
  expect(soundOf(doc({}), { ...NEVER_MASTERED, presetId: "safe" })).toBe(was);
  expect(soundOf(doc({ faderDb: -1 }), NEVER_MASTERED)).not.toBe(was);
  expect(
    soundOf(doc({}), { ...NEVER_MASTERED, loudnessTarget: null }),
  ).not.toBe(was);
});

it("is the same sound when the core gives the document back with its fields in another order", () => {
  const sorted = (value: unknown): unknown =>
    typeof value !== "object" || value === null || Array.isArray(value)
      ? value
      : Object.fromEntries(
          Object.entries(value)
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([key, inner]) => [key, sorted(inner)]),
        );
  const doc = { tracks: [{ id: "a", faderDb: 0 }], hybridBus: null } as never;
  expect(soundOf(doc, sorted(NEVER_MASTERED) as MasterChain)).toBe(
    soundOf(doc, NEVER_MASTERED),
  );
});
