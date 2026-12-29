import { tip } from "./tips";

/** The screens of a song, in order (SPEC §5.2). */
export const STEPS = [
  { id: "split", label: "Split", tip: "step-split" },
  { id: "mix", label: "Mix", tip: "step-mix" },
  { id: "master", label: "Master", tip: "step-master" },
  { id: "export", label: "Export", tip: "step-export" },
] as const;

export type Step = (typeof STEPS)[number]["id"];

export function Steps({
  current,
  onChange,
}: {
  current: Step;
  onChange: (step: Step) => void;
}): React.JSX.Element {
  const at = STEPS.findIndex(({ id }) => id === current);
  return (
    <nav aria-label="Steps">
      <ol className="steps">
        {STEPS.map(({ id, label, tip: about }, i) => (
          <li key={id}>
            <button
              type="button"
              {...tip(about)}
              aria-current={id === current ? "step" : undefined}
              onClick={() => {
                onChange(id);
              }}
            >
              {i < at ? (
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 14 14"
                  aria-hidden="true"
                >
                  <path d="M2 7.5l3.5 3.5L12 3.5" />
                </svg>
              ) : (
                // The list says the number to a screen reader.
                <span aria-hidden="true">{i + 1}</span>
              )}
              {label}
              {i < at && <span className="sr-only">, done</span>}
            </button>
          </li>
        ))}
      </ol>
    </nav>
  );
}
