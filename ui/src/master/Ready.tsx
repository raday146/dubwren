/** "Is it ready?" (SPEC §4.7.7, §5.3): the loudness, "Check the song" and what it found. */

import { Fragment, useId } from "react";

import type { MasterChain } from "../../../contracts/src/project";
import ErrorNotice from "../ErrorNotice";
import ProgressBar from "../ProgressBar";
import { WORDS } from "../words";
import { groupsOf, type Row } from "./checks";
import SoloNote from "./SoloNote";
import type { MixCheck } from "./useMixCheck";
import { tip } from "../tips";

type Target = MasterChain["loudnessTarget"];
const TARGETS: { value: Target; label: string }[] = [
  { value: null, label: "As it is" },
  { value: -16, label: "−16 LUFS" },
  { value: -14, label: "−14 LUFS" },
];

/** What a mark means, for who does not see it, and how it is drawn. */
const MARKS: Record<Row["status"], { word: string; path: string }> = {
  pass: { word: "Good:", path: "M2 7.5l3.5 3.5L12 3.5" },
  warning: {
    word: "Look at this:",
    path: "M7 1.5L13 12.5H1z M7 5.5v3 M7 10v1",
  },
  unsure: {
    word: "Not sure:",
    path: "M4.5 5a2.5 2.5 0 1 1 3.6 2.3C7.3 7.7 7 8 7 9 M7 11v1",
  },
  info: { word: "For information:", path: "M7 2.5v1.2 M7 6v6" },
};

const BUTTONS: Record<NonNullable<Row["action"]>, string> = {
  mix: "Open Mix",
  mono: "Listen in mono",
  listen: "Hear the first one",
};

const PHASES: Record<string, string> = {
  rendering: "Making the finished song…",
  checking: "Measuring it…",
};

function Result({
  row,
  onAct,
}: {
  row: Row;
  onAct: (row: Row) => void;
}): React.JSX.Element {
  const { word, path } = MARKS[row.status];
  const { action } = row;
  return (
    <li data-status={row.status}>
      <svg width="16" height="16" viewBox="0 0 14 14" aria-hidden="true">
        <path d={path} />
      </svg>
      <span className="check-text">
        <span className="sr-only">{word}</span> {row.text}
        {row.note && <small>{row.note}</small>}
        {row.next && <small>{row.next}</small>}
      </span>
      {row.value && <span className="num">{row.value}</span>}
      {action && (
        <button
          type="button"
          onClick={() => {
            onAct(row);
          }}
        >
          {BUTTONS[action]}
        </button>
      )}
    </li>
  );
}

export default function Ready({
  projectId,
  target,
  onTarget,
  check,
  changed,
  soloed,
  onAct,
  onOpenMix,
}: {
  projectId: string;
  target: Target;
  onTarget: (target: Target) => void;
  check: MixCheck;
  /** The song is another one than was checked. */
  changed: boolean;
  /** The names of the tracks on Solo: only they are mastered. */
  soloed: string[];
  onAct: (row: Row) => void;
  onOpenMix: () => void;
}): React.JSX.Element {
  const title = useId();
  const loudness = useId();
  const { state, last } = check;
  const running = state.kind === "running";
  return (
    <section aria-labelledby={title} className="fit ready">
      <div className="fit-head">
        <h2 id={title}>{WORDS.mixCheck}</h2>
        <span role="radiogroup" aria-label="Loudness" className="segmented">
          {TARGETS.map(({ value, label }) => (
            <label key={label}>
              <input
                type="radio"
                name={loudness}
                checked={target === value}
                onChange={() => {
                  onTarget(value);
                }}
              />
              {label}
            </label>
          ))}
        </span>
      </div>
      <SoloNote names={soloed} what="mastered" onOpenMix={onOpenMix} />
      {state.kind === "failed" && (
        <ErrorNotice
          message={state.error.message}
          action={{ label: "Try again", run: check.start }}
          report={{ projectId, error: state.error }}
          details={state.error.details}
        />
      )}
      {last ? (
        <div className="results" data-changed={changed || undefined}>
          {groupsOf(last.result, last.target).map(({ title: about, rows }) => (
            <Fragment key={about}>
              <h3>{about}</h3>
              <ul aria-label={about}>
                {rows.map((row) => (
                  <Result key={row.id} row={row} onAct={onAct} />
                ))}
              </ul>
            </Fragment>
          ))}
        </div>
      ) : (
        <p className="info">
          Nothing checked yet. Check the song to see if it is ready to go out.
        </p>
      )}
      <div className="check-run">
        {running ? (
          <div>
            <p aria-live="polite">{PHASES[state.phase] ?? "Starting…"}</p>
            <ProgressBar label="Check progress" pct={state.pct} />
          </div>
        ) : (
          state.kind === "idle" && (
            <button type="button" {...tip("check")} onClick={check.start}>
              Check the song
            </button>
          )
        )}
        <span role="status" className="info">
          {changed && !running ? "Changed since the last check" : ""}
        </span>
      </div>
    </section>
  );
}
