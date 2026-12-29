/** The Master screen's values (SPEC §4.7.2, §5.3): how each is shown and typed, and what sets it. */

import type { MasterChain } from "../../../contracts/src/project";
import type { Scale } from "../mix/Control";
import { clamp } from "../mix/rules";
import { amount, number, signedDb } from "../mix/scales";

export type Change = (master: MasterChain) => MasterChain;

/** At most `decimals` of them, and never fewer than `least`. */
function trimmed(value: number, decimals: number, least = 0): string {
  const [whole = "", part = ""] = value.toFixed(decimals).split(".");
  const kept = part.replace(/0+$/, "").padEnd(least, "0");
  return kept ? `${whole}.${kept}` : whole;
}

const percent = (min: number, max: number, reset: number): Scale => ({
  ...amount(min, max, reset, "%"),
  format: (value) => `${String(value ?? reset)}%`,
});

const cents = (max: number): Scale => ({
  ...amount(0, max, 0, "cents", 1),
  format: (value) => {
    const text = trimmed(value ?? 0, 1);
    return `${text} ${text === "1" ? "cent" : "cents"}`;
  },
  parse: (text) => number(text, /cents?$/i),
});

/** Small amounts of dB, to a hundredth. */
const fineDb = (max: number): Scale => ({
  ...amount(0, max, 0, "dB", 2),
  step: 0.05,
  format: (value) => `${trimmed(value ?? 0, 2, 1)} dB`,
});

export const SCALES = {
  inputTrimDb: signedDb(-12, 12),
  driveDb: amount(0, 9, 0, "dB", 1),
  mixPct: percent(0, 100, 0),
  toneDb: signedDb(-3, 0),
  lowShelfDb: signedDb(0, 3),
  highShelfDb: signedDb(-9, 0),
  wowCents: cents(12),
  wowHz: { ...amount(0.3, 1, 0.5, "Hz", 2), step: 0.05 },
  flutterCents: cents(3),
  flutterHz: amount(4, 10, 6, "Hz", 1),
  drift: {
    ...amount(0, 1, 0.2, "%", 2),
    step: 0.05,
    format: (value) => `${String(Math.round((value ?? 0) * 100))}%`,
    parse: (text) => {
      const value = number(text, /%$/);
      return value === undefined ? undefined : value / 100;
    },
  },
  widthPct: percent(70, 130, 100),
  asymDb: fineDb(0.3),
  asymDelaySamples: {
    ...amount(0, 3, 0, "samples"),
    format: (value) =>
      `${String(value ?? 0)} ${value === 1 ? "sample" : "samples"}`,
    parse: (text) => number(text, /samples?$/i),
  },
  amountPct: percent(0, 100, 30),
  depthDb: fineDb(1),
  periodSec: amount(4, 16, 8, "s", 1),
  ceilingDbtp: {
    ...signedDb(-6, -1, -1),
    format: (value) => `−${Math.abs(value ?? -1).toFixed(1)} dBTP`,
    parse: (text) => number(text, /db(tp)?$/i),
  },
  releaseMs: amount(50, 200, 100, "ms"),
} satisfies Record<string, Scale>;

/** What was typed, as the document takes it: in the range, and on the scale's last decimal. */
export function held(value: number, { min, max, decimals }: Scale): number {
  const unit = 10 ** decimals;
  return Math.round(clamp(value, { min, max }) * unit) / unit;
}

/** No shelves: what settings from before v6 have. The corners are where a turned one starts. */
export const FLAT: NonNullable<MasterChain["shelves"]> = {
  lowDb: 0,
  lowHz: 200,
  highDb: 0,
  highHz: 5000,
};

const setShelf =
  (key: "lowDb" | "highDb") =>
  (db: number): Change =>
  (m) =>
    db === 0 && !m.shelves
      ? m
      : { ...m, shelves: { ...(m.shelves ?? FLAT), [key]: db } };
export const setLowShelf = setShelf("lowDb");
export const setTopEnd = setShelf("highDb");

/** Warmth, Wobble, Width, Movement and Top end: each on one setting. */
export const setWarmth =
  (driveDb: number): Change =>
  (m) => ({ ...m, saturation: { ...m.saturation, driveDb } });

/**
 * Zero is off, for the whole module; above it the module is on, with its stored flutter. A module
 * that is off keeps the depth that its switch brings back.
 */
export const setWobble =
  (wowCents: number): Change =>
  (m) =>
    wowCents === 0 && !m.wowFlutter.enabled
      ? m
      : {
          ...m,
          wowFlutter: { ...m.wowFlutter, wowCents, enabled: wowCents > 0 },
        };

export const setWidth =
  (widthPct: number): Change =>
  (m) => ({ ...m, stereo: { ...m.stereo, widthPct } });

export const setMovement =
  (depthDb: number): Change =>
  (m) =>
    depthDb === 0 && !m.gainDrift.enabled
      ? m
      : {
          ...m,
          gainDrift: { ...m.gainDrift, depthDb, enabled: depthDb > 0 },
        };
