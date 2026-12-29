/** The Mix check in plain words (SPEC §4.7.7): one row for each thing it found. */

import type { MasterChain } from "../../../contracts/src/project";

/** What `mix_check` returns (Appendix A.1). */
export interface MixCheckResult {
  /** Names the render that was measured; see `mix_check_id`. */
  renderId: string;
  checks: Check[];
}

export interface Check {
  id:
    | "loudness"
    | "stereo-phase"
    | "mono-low-end"
    | "loop-timing"
    | "loop-phase"
    | "clipping";
  measured: "mix" | "master";
  /** `null`: nothing to measure. */
  values: { name: string; value: number | null; unit: string }[];
  status: "pass" | "warning" | "unsure" | "info";
  reasons?: ("peak" | "quiet")[];
  /** `[startSec, endSec]`. */
  ranges?: [number, number][];
}

export interface Row {
  id: Check["id"] | "peak";
  status: Check["status"];
  text: string;
  value?: string;
  /** What else is worth knowing. */
  note?: string;
  /** What to do about a warning. */
  next?: string;
  /** What its button does: opens Mix, plays the place in mono, or plays it. */
  action?: "mix" | "mono" | "listen";
  /** The first place it is about. */
  atSec?: number;
}

/** Under this the whole song is so wide that mono changes it (§4.7.2). */
const WIDE = 0.3;

export function signed(value: number, digits: number): string {
  const text = Math.abs(value).toFixed(digits);
  return value < 0 && Number(text) !== 0 ? `−${text}` : text;
}

type Target = MasterChain["loudnessTarget"];

/** The words for one check; loudness and peaks are one check and two rows. */
function rowsOf(check: Check, target: Target): Row[] {
  const { id, status, reasons = [], ranges } = check;
  const read = (name: string): number | null =>
    check.values.find((v) => v.name === name)?.value ?? null;
  const show = (
    name: string,
    digits: number,
    words: (value: string) => string,
  ): string | undefined => {
    const value = read(name);
    return value === null ? undefined : words(signed(value, digits));
  };
  const atSec = ranges?.[0]?.[0];
  const row = (good: string, value: string | undefined, bad: Partial<Row>) =>
    status === "warning"
      ? { id, status, value, atSec, text: good, ...bad }
      : { id, status, value, text: good };

  switch (id) {
    case "loudness": {
      const lufs = show("lufsI", 1, (v) => `${v} LUFS`);
      if (lufs === undefined) {
        const text = "Nothing to measure: the song is silent";
        return [{ id, status, text, value: undefined }];
      }
      const loudness: Row = reasons.includes("quiet")
        ? {
            id,
            status: "warning",
            text: "Quieter than your target",
            value: `${lufs}, target ${signed(target ?? 0, 0)}`,
            next: "Look for a track left on Solo in Mix, or choose a lower target.",
            action: "mix",
          }
        : {
            id,
            status: "pass",
            text:
              target === null
                ? "Loudness is left as it is"
                : "Loudness is on target",
            value: lufs,
          };
      const reduction = read("reductionDb") ?? 0;
      const high = reasons.includes("peak");
      return [
        loudness,
        {
          id: "peak",
          status: high ? "warning" : "pass",
          text: high ? "Peaks are too high" : "Peaks are safe",
          value: show("truePeakDbtp", 1, (v) => `${v} dBTP`),
          note:
            reduction >= 0.05
              ? `The limiter turns the loudest moments down by up to ${reduction.toFixed(1)} dB.`
              : undefined,
          next: high
            ? "Lower the limiter's ceiling, under all settings."
            : undefined,
        },
      ];
    }
    case "clipping": {
      const overs = read("overs") ?? 0;
      return [
        row(
          "No clipping",
          `${String(overs)} ${overs === 1 ? "over" : "overs"}`,
          {
            text: "The song clips",
            next: "Lower the limiter's ceiling, under all settings.",
            action: "listen",
          },
        ),
      ];
    }
    case "stereo-phase": {
      const wide = (read("mean") ?? 1) < WIDE;
      const value = show("worst", 2, (v) => `correlation ${v} at worst`);
      return status === "warning" || wide
        ? [
            {
              id,
              status: "warning",
              text: "Some sounds get quieter in mono",
              value,
              next: "Hear what drops away. If you miss it, lower Width.",
              action: "mono",
              atSec,
            },
          ]
        : [{ id, status, text: "Nothing gets lost in mono", value }];
    }
    case "mono-low-end":
      return [
        row(
          "Low end is solid in mono",
          show("lossDb", 1, (v) => `${v} dB lost`),
          {
            text: "The low end gets weaker in mono",
            next: "Lower Width, or look for a wide bass or kick in Mix.",
            action: "mono",
          },
        ),
      ];
    case "loop-timing": {
      const value = show("lagMs", 1, (v) => `${v} ms off`);
      if (status === "unsure") {
        const text = "Are the new drums in time? Can't tell, trust your ear";
        return [{ id, status, text }];
      }
      if (status === "info") {
        return [
          { id, status, text: "New drums are where you placed them", value },
        ];
      }
      return [
        row("New drums are in time", value, {
          text: "New drums are out of time",
          next: "Align or nudge them in Mix.",
          action: "mix",
        }),
      ];
    }
    case "loop-phase": {
      const value = show("correlation", 2, (v) => `correlation ${v}`);
      if (status === "unsure") {
        const text = "Are the new drums in phase? Can't tell, trust your ear";
        return [{ id, status, text }];
      }
      if (status === "info") {
        return [
          { id, status, text: "New drums against the rest, low end", value },
        ];
      }
      return [
        row("New drums are in phase", value, {
          text: "New drums take low end away",
          next: "The loop may be upside down. Nudge it, or try another, in Mix.",
          action: "mix",
        }),
      ];
    }
  }
}

const ORDER: Check["id"][] = [
  "loudness",
  "clipping",
  "stereo-phase",
  "mono-low-end",
  "loop-timing",
  "loop-phase",
];

/** The rows under what they were measured on. */
export function groupsOf(
  { checks }: MixCheckResult,
  target: Target,
): { title: string; rows: Row[] }[] {
  const sorted = [...checks].sort(
    (a, b) => ORDER.indexOf(a.id) - ORDER.indexOf(b.id),
  );
  const of = (measured: Check["measured"]): Row[] =>
    sorted
      .filter((check) => check.measured === measured)
      .flatMap((check) => rowsOf(check, target));
  return [
    { title: "The mastered song", rows: of("master") },
    { title: "Your mix", rows: of("mix") },
  ].filter(({ rows }) => rows.length > 0);
}
