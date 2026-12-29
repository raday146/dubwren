/** How each strip value is shown and typed: real units (SPEC §5.1). */

import type { Scale } from "./Control";
import { RANGES } from "./rules";

/** The number in `text`, typed with or without its unit and with either minus sign. */
export function number(text: string, unit: RegExp): number | undefined {
  const bare = text.replace("−", "-").replace(unit, "").trim();
  const value = Number(bare);
  return bare === "" || !Number.isFinite(value) ? undefined : value;
}

function formatDb(value: number | null): string {
  if (value === null) return "−∞ dB";
  const sign = value > 0 ? "+" : value < 0 ? "−" : "";
  return `${sign}${Math.abs(value).toFixed(1)} dB`;
}

const gain = {
  reset: 0,
  step: 0.5,
  decimals: 1,
  format: formatDb,
};

export const TRIM: Scale = {
  ...RANGES.trimDb,
  ...gain,
  parse: (text) => number(text, /db$/i),
};

export const FADER: Scale = {
  ...RANGES.faderDb,
  ...gain,
  floorIsNull: true,
  parse: (text) =>
    /^[-−]\s*(inf|∞)(\s*db)?$/i.test(text) ? null : number(text, /db$/i),
};

export const PAN: Scale = {
  ...RANGES.pan,
  reset: 0,
  step: 0.05,
  decimals: 2,
  format: (value) => {
    const percent = Math.round((value ?? 0) * 100);
    if (percent === 0) return "C";
    return `${percent < 0 ? "L" : "R"}${String(Math.abs(percent))}`;
  },
  // As shown (`L40`), or a percentage with its sign.
  parse: (text) => {
    if (/^c(entre|enter)?$/i.test(text)) return 0;
    const side = /^[lr]/i.exec(text)?.[0].toLowerCase();
    const value = number(side ? text.slice(1) : text, /%$/);
    if (value === undefined) return undefined;
    return (side === "l" ? -value : value) / 100;
  },
};

function frequency(
  range: { min: number; max: number },
  reset: number,
): Scale & { reset: number } {
  return {
    ...range,
    reset,
    step: 1,
    decimals: 0,
    log: true,
    format: (value) => {
      const hz = value ?? reset;
      return hz < 1000 ? `${String(hz)} Hz` : `${(hz / 1000).toFixed(1)} kHz`;
    },
    parse: (text) => {
      const kilo = /k(hz)?$/i.test(text);
      const value = number(text, /k?(hz)?$/i);
      return value === undefined ? undefined : value * (kilo ? 1000 : 1);
    },
  };
}

export const HPF = frequency(RANGES.hpfHz, RANGES.hpfHz.min);
export const LPF = frequency(RANGES.lpfHz, RANGES.lpfHz.max);

/** A plain amount with its unit: "120 ms", "20 %". */
export function amount(
  min: number,
  max: number,
  reset: number,
  unit: string,
  decimals = 0,
): Scale {
  return {
    min,
    max,
    reset,
    step: decimals ? 0.5 : 1,
    decimals,
    format: (value) => `${(value ?? reset).toFixed(decimals)} ${unit}`,
    parse: (text) => number(text, new RegExp(`${unit}$`, "i")),
  };
}

export const signedDb = (min: number, max: number, reset = 0): Scale => ({
  ...gain,
  min,
  max,
  reset,
  parse: TRIM.parse,
});

/** The Hybrid Bus's values: the ranges of the SPEC §4.8.13 module table, the defaults of its bus. */
export const BUS = {
  autoGainDb: signedDb(-12, 12),
  balanceDb: signedDb(-6, 6),
  toneDb: signedDb(-3, 3),
  /** No low-pass until a cliff is found (or the user sets one). */
  lowPassHz: {
    ...frequency({ min: 8000, max: 20_000 }, 20_000),
    reset: null,
  },
  satDriveDb: amount(0, 6, 1.5, "dB", 1),
  satMixPct: amount(0, 60, 20, "%"),
  duckDepthDb: amount(0, 4, 1.5, "dB", 1),
  duckHz: frequency({ min: 80, max: 250 }, 150),
  duckReleaseMs: amount(40, 400, 120, "ms"),
  duckLookaheadMs: amount(0, 10, 5, "ms", 1),
  /** The fader's −60 dB floor stands for −∞. */
  sendDb: { ...FADER, max: 0, reset: -18 },
  /** The table gives the return no range; the fader's, without its −∞. */
  returnDb: signedDb(RANGES.faderDb.min, RANGES.faderDb.max),
  thresholdDb: signedDb(-40, 0, -18),
  ratio: {
    ...amount(1.5, 4, 2, "", 1),
    format: (value) => `${(value ?? 2).toFixed(1)}:1`,
    parse: (text) => number(text, /:1$/),
  },
  kneeDb: amount(0, 12, 6, "dB", 1),
  glueAttackMs: amount(5, 50, 20, "ms"),
  glueReleaseMs: amount(50, 600, 200, "ms"),
  makeupDb: signedDb(0, 6),
  glueMixPct: amount(0, 100, 100, "%"),
} satisfies Record<string, Scale>;

/** "Tone" in Fit the drums (§5.3): the same field as the full settings' "High", said in words. */
export const TONE: Scale = {
  ...BUS.toneDb,
  format: (value) => {
    const db = value ?? 0;
    const word = db < 0 ? "Darker " : db > 0 ? "Brighter " : "";
    return word + formatDb(db);
  },
  // As shown, or the number alone.
  parse: (text) => TRIM.parse(text.replace(/^(darker|brighter)\s*/i, "")),
};
