import type { Advanced } from "./types";

// `normal` is SPEC §4.3's default. The limits are the ones the core accepts.
const CONTROLS = [
  {
    name: "overlap",
    label: "Overlap",
    min: 0,
    max: 0.95,
    step: 0.05,
    normal: 0.25,
  },
  { name: "shifts", label: "Shifts", min: 0, max: 20, step: 1, normal: 0 },
] as const;

/**
 * "Advanced (overlap, shifts)" (SPEC §5.3): a value never touched is not sent. Stems made
 * with other values than the ones set here are separated again.
 */
export default function AdvancedSettings({
  value,
  onChange,
  current,
}: {
  value: Advanced;
  onChange: (value: Advanced) => void;
  /** What made the stems the project has. */
  current?: { overlap: number; shifts: number };
}): React.JSX.Element {
  return (
    <details className="advanced">
      <summary>Advanced (overlap, shifts)</summary>
      {CONTROLS.map(({ name, label, min, max, step, normal }) => (
        <div key={name}>
          <label>
            {label}{" "}
            <input
              type="range"
              aria-label={label}
              min={min}
              max={max}
              step={step}
              value={value[name] ?? normal}
              onChange={(e) => {
                onChange({ ...value, [name]: Number(e.target.value) });
              }}
            />{" "}
            <output>{value[name] ?? normal}</output>
          </label>
        </div>
      ))}
      <small>
        {"Applies to the next separation." +
          (current
            ? ` Current stems: overlap ${current.overlap}, shifts ${current.shifts}.`
            : "")}
      </small>
    </details>
  );
}
