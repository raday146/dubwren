// Prep Preset schema types (SPEC §4.8.4). This file is the source of truth:
// `npm run gen -w @dubwren/contracts` turns it into prep-preset.schema.json, and the engine's
// Pydantic models are generated from that schema (`just gen-contracts`).
// Ranges below follow the op table in SPEC §4.8.6; `@minimum`/`@maximum` become JSON Schema bounds.

export type StemName = "drums" | "bass" | "vocals" | "other" | "guitar" | "piano";
export type DerivedName = "no_drums" | "no_bass" | "no_vocals" | "no_other";

export type Highpass = {
  op: "highpass";
  /** @minimum 20 @maximum 1000 */
  freqHz: number;
  slope: 12 | 24;
  enabled?: boolean;
};

export type Lowpass = {
  op: "lowpass";
  /** @minimum 1000 @maximum 20000 */
  freqHz: number;
  slope: 12 | 24;
  enabled?: boolean;
};

export type Shelf = {
  op: "shelf";
  kind: "low" | "high";
  /** @minimum 20 @maximum 16000 */
  freqHz: number;
  /** @minimum -6 @maximum 6 */
  gainDb: number;
  enabled?: boolean;
};

export type Peq = {
  op: "peq";
  /** @minimum 20 @maximum 16000 */
  freqHz: number;
  /** @minimum 0.3 @maximum 4 */
  q: number;
  /** @minimum -6 @maximum 6 */
  gainDb: number;
  channels: "both" | "left" | "right";
  enabled?: boolean;
};

export type Gain = {
  op: "gain";
  /** @minimum -24 @maximum 6 */
  db: number;
  enabled?: boolean;
};

export type Saturate = {
  op: "saturate";
  /** @minimum 0 @maximum 9 */
  driveDb: number;
  /** @minimum 0 @maximum 100 */
  mixPct: number;
  enabled?: boolean;
};

export type MonoBass = {
  op: "monoBass";
  /** @minimum 60 @maximum 200 */
  belowHz: number;
  enabled?: boolean;
};

export type Width = {
  op: "width";
  /** @minimum 0 @maximum 150 */
  pct: number;
  enabled?: boolean;
};

export type TapeWobble = {
  op: "tapeWobble";
  /** @minimum 0 @maximum 6 */
  wowCents: number;
  /** @minimum 0.3 @maximum 1 */
  wowHz: number;
  enabled?: boolean;
};

export type Op = Highpass | Lowpass | Shelf | Peq | Gain | Saturate | MonoBass | Width | TapeWobble;

export type ExposedParam = {
  label: string;
  /** Each target is an RFC 6901 JSON Pointer into the Prep Preset. `map` derives value*mul + add. */
  targets: Array<{ pointer: string; map?: { mul?: number; add?: number } }>;
  kind: "number" | "boolean" | "enum";
  min?: number;
  max?: number;
  step?: number;
  unit?: "dB" | "Hz" | "%" | "¢";
  options?: string[];
  default: number | boolean | string;
};

export type PrepPreset = {
  schemaVersion: 1;
  /**
   * Kebab-case, unique.
   * @pattern ^[a-z0-9]+(-[a-z0-9]+)*$
   */
  id: string;
  /**
   * Semver; bump whenever ops or defaults change.
   * @pattern ^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$
   */
  version: string;
  name: string;
  description: string;
  builtIn: boolean;
  basedOn?: { id: string; version: string };
  separation: {
    model: "htdemucs";
    needs: StemName[];
  };
  derive?: Array<{
    name: DerivedName;
    method: "minus" | "add";
  }>;
  outputs: Array<{
    stem: StemName | DerivedName;
    role: "main" | "guide";
    chain: Op[];
  }>;
  stemLink: { enabled: boolean; maxPeakDbfs: number };
  params?: Record<string, ExposedParam>;
};
