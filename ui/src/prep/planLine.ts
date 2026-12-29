import { trackName } from "../words";
import type { ParamValue, PrepPlan, PrepPreset } from "./types";

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** Steps that a boolean knob switches on or off, by pointer. */
function enabledByKnobs(
  preset: PrepPreset,
  values: Record<string, ParamValue>,
): Map<string, boolean> {
  const map = new Map<string, boolean>();
  for (const [name, knob] of Object.entries(preset.params ?? {})) {
    if (knob.kind !== "boolean") continue;
    const value = values[name] ?? knob.default;
    for (const target of knob.targets) map.set(target.pointer, value === true);
  }
  return map;
}

/** Outputs that need real processing (an enabled step), by `stem/role`. */
function processedOutputs(
  preset: PrepPreset,
  values: Record<string, ParamValue>,
): Set<string> {
  const overrides = enabledByKnobs(preset, values);
  const out = new Set<string>();
  preset.outputs.forEach((output, i) => {
    const active = output.chain.some(
      (step, j) =>
        overrides.get(`/outputs/${String(i)}/chain/${String(j)}/enabled`) ??
        step.enabled !== false,
    );
    if (active) out.add(`${output.stem}/${output.role}`);
  });
  return out;
}

/**
 * The one-line plan under the knobs (SPEC §5.3), e.g.
 * "Reusing stems ✓ · derive Music · will process 1 stem".
 */
export function planLine(
  plan: PrepPlan,
  preset: PrepPreset,
  values: Record<string, ParamValue>,
): string {
  const { separation } = plan;
  const parts = [
    separation.action === "reuse"
      ? "Reusing stems ✓"
      : `Will ${separation.current ? "re-" : ""}separate (${plural(separation.stemCount ?? 4, "stem")}, ${separation.model})`,
  ];
  const derive = plan.derive
    .filter((d) => !d.cached)
    .map((d) => trackName(d.name));
  if (derive.length > 0) parts.push(`derive ${derive.join(", ")}`);

  const todo = plan.outputs.filter((o) => !o.cached);
  if (todo.length === 0) {
    parts.push("already prepared ✓");
    return parts.join(" · ");
  }
  const processed = processedOutputs(preset, values);
  const work = todo.filter((o) => processed.has(`${o.stem}/${o.role}`));
  if (work.length > 0) {
    parts.push(`will process ${plural(work.length, "stem")}`);
  } else {
    parts.push(`will copy ${plural(todo.length, "stem")}`);
  }
  return parts.join(" · ");
}
