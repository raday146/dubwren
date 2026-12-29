import { fieldValue, opLabel, stepViews, type FieldSpec } from "./stepFields";
import { trackName } from "../words";
import type { ParamValue, PrepPreset } from "./types";

interface Props {
  preset: PrepPreset;
  /** Knob values the user has moved (not the defaults). */
  movedKnobs: Record<string, ParamValue>;
  /** Step edits not saved yet, by JSON Pointer. */
  edits: Record<string, ParamValue>;
  onEdit: (pointer: string, value: ParamValue) => void;
}

function Field({
  spec,
  label,
  pointer,
  value,
  onEdit,
}: {
  spec: FieldSpec;
  label: string;
  pointer: string;
  value: ParamValue;
  onEdit: (value: ParamValue) => void;
}): React.JSX.Element {
  if (spec.kind === "choice") {
    return (
      <div role="radiogroup" aria-label={label} className="choices">
        <span>{spec.label}</span>{" "}
        {spec.options.map((option) => (
          <label key={option}>
            <input
              type="radio"
              name={pointer}
              aria-label={option}
              checked={String(value) === option}
              onChange={() => {
                onEdit(typeof value === "number" ? Number(option) : option);
              }}
            />
            {option}{" "}
          </label>
        ))}
      </div>
    );
  }
  const shown = typeof value === "number" ? value : spec.min;
  return (
    <label>
      {spec.label}{" "}
      <input
        type="range"
        aria-label={label}
        min={spec.min}
        max={spec.max}
        step={spec.step}
        value={shown}
        onChange={(e) => {
          // Round away float noise from the step arithmetic (0.1 + 0.2).
          onEdit(Number(Number(e.target.value).toFixed(4)));
        }}
      />{" "}
      <output>
        {shown}
        {spec.unit && ` ${spec.unit}`}
      </output>
    </label>
  );
}

/** `no_drums` is "Music"; `drums (guide)` "Old drums". */
const outputName = (output: string): string =>
  trackName(output.replace(" (guide)", ".guide"));

/** "All step settings" (SPEC §4.8.12): every step of every output, limited to the schema ranges. */
export default function StepSettings({
  preset,
  movedKnobs,
  edits,
  onEdit,
}: Props): React.JSX.Element {
  const views = stepViews(preset);
  return (
    <details>
      <summary>All step settings</summary>
      <div role="group" aria-label="All step settings">
        {views.map((view, i) => {
          const name = opLabel(view.op);
          const at = (field: string): ParamValue | undefined =>
            fieldValue(preset, `${view.pointer}/${field}`, movedKnobs, edits);
          return (
            <div key={view.pointer}>
              {views[i - 1]?.output !== view.output && (
                <h4>{outputName(view.output)}</h4>
              )}
              <label>
                <input
                  type="checkbox"
                  role="switch"
                  aria-label={`${name} on`}
                  checked={at("enabled") !== false}
                  onChange={(e) => {
                    onEdit(`${view.pointer}/enabled`, e.target.checked);
                  }}
                />{" "}
                <strong>{name}</strong>
              </label>
              {view.fields.map((spec) => {
                const pointer = `${view.pointer}/${spec.name}`;
                return (
                  <Field
                    key={pointer}
                    spec={spec}
                    label={`${name} ${spec.label}`}
                    pointer={pointer}
                    value={at(spec.name) ?? 0}
                    onEdit={(value) => {
                      onEdit(pointer, value);
                    }}
                  />
                );
              })}
            </div>
          );
        })}
      </div>
    </details>
  );
}
