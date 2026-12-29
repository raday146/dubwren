import schema from "../../../contracts/prep-preset.schema.json";

import type { ParamValue, PrepPreset, PrepStep } from "./types";

/** One editable field of a step, limited by the schema (SPEC §4.8.6). */
export type FieldSpec =
  | {
      kind: "number";
      name: string;
      label: string;
      unit: string;
      min: number;
      max: number;
      step: number;
    }
  | { kind: "choice"; name: string; label: string; options: string[] };

interface SchemaProperty {
  type?: string;
  const?: string;
  minimum?: number;
  maximum?: number;
  enum?: (string | number)[];
}

const OP_LABELS: Record<string, string> = {
  highpass: "High-pass",
  lowpass: "Low-pass",
  shelf: "Shelf",
  peq: "Peak EQ",
  gain: "Gain",
  saturate: "Saturation",
  monoBass: "Mono bass",
  width: "Stereo width",
  tapeWobble: "Tape wobble",
};

const FIELD_LABELS: Record<string, [label: string, unit: string]> = {
  freqHz: ["Frequency", "Hz"],
  belowHz: ["Below", "Hz"],
  gainDb: ["Gain", "dB"],
  db: ["Gain", "dB"],
  driveDb: ["Drive", "dB"],
  q: ["Q", ""],
  mixPct: ["Mix", "%"],
  pct: ["Width", "%"],
  wowCents: ["Wow depth", "¢"],
  wowHz: ["Wow rate", "Hz"],
  slope: ["Slope", ""],
  kind: ["Type", ""],
  channels: ["Channels", ""],
};

/** A slider step that gives about 100 to 1000 positions across the range. */
function sliderStep(min: number, max: number): number {
  const range = max - min;
  if (range <= 2) return 0.01;
  return range <= 20 ? 0.1 : 1;
}

function specOf(name: string, prop: SchemaProperty): FieldSpec | null {
  const [label, unit] = FIELD_LABELS[name] ?? [name, ""];
  if (prop.enum) {
    return { kind: "choice", name, label, options: prop.enum.map(String) };
  }
  if (
    prop.type === "number" &&
    prop.minimum !== undefined &&
    prop.maximum !== undefined
  ) {
    const { minimum: min, maximum: max } = prop;
    return {
      kind: "number",
      name,
      label,
      unit,
      min,
      max,
      step: sliderStep(min, max),
    };
  }
  return null;
}

function opFields(): Record<string, FieldSpec[]> {
  const out: Record<string, FieldSpec[]> = {};
  for (const def of Object.values(schema.definitions)) {
    const props = (def as { properties?: Record<string, SchemaProperty> })
      .properties;
    const op = props?.op?.const;
    if (!props || !op) continue;
    out[op] = Object.entries(props).flatMap(([name, prop]) => {
      const spec =
        name === "op" || name === "enabled" ? null : specOf(name, prop);
      return spec ? [spec] : [];
    });
  }
  return out;
}

const FIELDS = opFields();

export function opLabel(op: string): string {
  return OP_LABELS[op] ?? op;
}

export interface StepView {
  /** `/outputs/<i>/chain/<j>`, the JSON Pointer of the step. */
  pointer: string;
  output: string;
  op: string;
  step: PrepStep;
  fields: FieldSpec[];
}

/** Every step of every output, in order; an output with an empty chain has none. */
export function stepViews(preset: PrepPreset): StepView[] {
  return preset.outputs.flatMap((output, i) =>
    output.chain.map((step, j) => ({
      pointer: `/outputs/${i}/chain/${j}`,
      output: output.role === "guide" ? `${output.stem} (guide)` : output.stem,
      op: step.op,
      step,
      fields: (FIELDS[step.op] ?? []).filter((f) => step[f.name] !== undefined),
    })),
  );
}

/**
 * The value a field shows: the user's step edit, else the value of a knob they moved that drives
 * it, else the preset's own value. Knobs left alone are not applied (their default is already
 * the preset's value).
 */
export function fieldValue(
  preset: PrepPreset,
  pointer: string,
  movedKnobs: Record<string, ParamValue>,
  edits: Record<string, ParamValue>,
): ParamValue | undefined {
  if (pointer in edits) return edits[pointer];
  for (const [id, knob] of Object.entries(preset.params ?? {})) {
    const target = knob.targets.find((t) => t.pointer === pointer);
    const value = movedKnobs[id];
    if (!target || value === undefined) continue;
    if (knob.kind !== "number" || typeof value !== "number") return value;
    return value * (target.map?.mul ?? 1) + (target.map?.add ?? 0);
  }
  const [, , i, , j, field] = pointer.split("/");
  const step = preset.outputs[Number(i)]?.chain[Number(j)];
  const own = field === undefined ? undefined : step?.[field];
  return field === "enabled" ? (own ?? true) : own;
}

/** Edits that a knob on `pointers` would overwrite. */
export function withoutPointers(
  edits: Record<string, ParamValue>,
  pointers: string[],
): Record<string, ParamValue> {
  return Object.fromEntries(
    Object.entries(edits).filter(([p]) => !pointers.includes(p)),
  );
}
