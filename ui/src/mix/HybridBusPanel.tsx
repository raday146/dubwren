/**
 * "Fit the drums" (SPEC §4.8.13, §5.3): the Hybrid Bus in plain words. Match to song (Auto-Match),
 * Before / After (the bus's switch), four controls over one field each, and all of the bus's
 * settings behind "Show all settings". Every value is the document's; an edit here goes on the
 * bus's `touched` list, so that Auto-Match leaves it alone.
 */

import { invoke } from "@tauri-apps/api/core";
import { useId, useState } from "react";

import type {
  HybridBus,
  ProjectDocument,
} from "../../../contracts/src/project";
import type { DocumentStore, Edit } from "../documentStore";
import ErrorNotice from "../ErrorNotice";
import { loopFits, slotState } from "../loop/drumLoop";
import { coreWrite, type DrumLoopCommands } from "../loop/useDrumLoop";
import { RANK, usePrimary } from "../primary";
import ProgressBar from "../ProgressBar";
import {
  applyMatch,
  editValues,
  type MatchMode,
  type MatchResult,
} from "./busEdits";
import FitControls from "./FitControls";
import Rows, { SWING_CODES } from "./HybridBusRows";
import type { MixTrack } from "./Mix";
import type { BusJob } from "./useBusJob";
import { useInputsChanged } from "./useInputsChanged";
import { tip } from "../tips";

/** What a job is doing, for its `phase` (Appendix A.1). */
const PHASES: Record<string, string> = {
  aligning: "Aligning the loop…",
  analyzing: "Measuring the loop and the guide…",
  "fitting-glue": "Fitting the glue…",
};

const UNCERTAIN = "alignment-uncertain";
const TEMPO = "tempo-mismatch";
/** What ends by itself (§5.3): once the loop is placed, with another loop or another BPM. */
const ENDS = [UNCERTAIN, TEMPO];
const WARNINGS: Record<string, string> = {
  [UNCERTAIN]:
    "The loop could not be aligned reliably. Check its timing by ear.",
  [TEMPO]:
    "The loop's tempo is more than 1 % off the project's, so it will drift.",
  "no-overlap":
    "The loop starts after the guide ends, so its tone and loudness were not matched.",
  "loudness-unavailable":
    "The guide or the loop is too quiet to measure, so the loudness was not matched.",
  "glue-target-missed":
    "The mix is too quiet for the glue's 1.5 dB of reduction; the closest threshold was used.",
  "glue-unavailable":
    "The bus is silent in the loudest part of the song, so the glue was not set.",
};

/** Kept while the app runs (§5.3), and nowhere else. */
const kept = {
  showsAll: false,
  /** Warnings the user has dismissed: the match they came from, and their code. */
  dismissed: new Set<string>(),
};

/** As on a launch. */
export function resetPanel(): void {
  kept.showsAll = false;
  kept.dismissed.clear();
}

interface PanelProps {
  projectId: string;
  doc: ProjectDocument;
  store: DocumentStore;
  tracks: MixTrack[];
  /** The Drum Loop slot's commands: the Timing row places the same loop. */
  loop: DrumLoopCommands;
  /** Auto-Match runs; the screen's, because the slot waits for it. */
  match: BusJob<MatchResult>;
  edit: (change: Edit, gesture?: string) => void;
}

/** For a loop that was loaded before the bus existed. */
function SetUp({
  projectId,
  store,
}: Pick<PanelProps, "projectId" | "store">): React.JSX.Element {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const primary = usePrimary(RANK.run);
  const create = (): void => {
    setBusy(true);
    setError(null);
    coreWrite(store, async () => {
      await invoke("hybrid_bus_create", { projectId });
      await store.load();
    })
      .catch((err: unknown) => {
        setError(String(err));
      })
      .finally(() => {
        setBusy(false);
      });
  };
  return (
    <>
      <p>
        The Hybrid Bus makes your drum loop and the song sound like one record.
      </p>
      <button
        type="button"
        className={primary ? "primary" : undefined}
        disabled={busy}
        onClick={create}
      >
        Set up the Hybrid Bus
      </button>
      {error && (
        <ErrorNotice
          message={error}
          action={{ label: "Try again", run: create }}
          report={{ projectId, error }}
        />
      )}
    </>
  );
}

function Bus({
  projectId,
  doc,
  bus,
  store,
  tracks,
  loop,
  match,
  edit,
  titleId,
}: PanelProps & { bus: HybridBus; titleId: string }): React.JSX.Element {
  const [mode, setMode] = useState<MatchMode>("fill");
  const inputsChanged = useInputsChanged(doc);
  const keyTrack = doc.tracks.find((t) => t.id === bus.keyTrackId);
  const primary = usePrimary(RANK.run);
  const running = match.state.kind === "running";
  const needsLoop = useId();
  const why = useId();
  const settings = useId();
  // A core write under a running match would cost the match's undo step (`DocumentStore.save`).
  const matchButton = {
    disabled: keyTrack === undefined || running || loop.busy,
    "aria-describedby": !keyTrack ? needsLoop : loop.busy ? why : undefined,
  };
  const [showsAll, setShowsAll] = useState(kept.showsAll);
  const [, redraw] = useState(0);

  const runMatch = (as: MatchMode): void => {
    setMode(as);
    match.start({ mode: as }, (result, started) => {
      const change = applyMatch(started, result);
      const now = store.snapshot().doc;
      if (now && change(now) === now) {
        match.fail(
          "The drum loop changed while it was being matched, so nothing was applied.",
        );
      } else edit(change);
    });
  };
  // The record keeps what the run found; whether the timing still waits for the user is the
  // slot's to say, as it is no longer so once they have placed the loop (§4.8.14).
  const uncertain =
    slotState(keyTrack ?? null, loop.job, {
      touched: bus.touched,
      uncertainAt: loop.uncertainAt,
    }) === "uncertain";
  const from = (code: string): string =>
    JSON.stringify([projectId, bus.autoMatch?.ranAt, code]);
  const warnings = [...new Set(bus.autoMatch?.warnings)].filter(
    (code) =>
      code !== UNCERTAIN &&
      !SWING_CODES.includes(code) &&
      !kept.dismissed.has(from(code)) &&
      (code !== TEMPO || !loopFits(keyTrack?.drumLoop?.loopBpm, doc.bpm.value)),
  );
  if (uncertain) warnings.unshift(UNCERTAIN);
  const compare = useId();
  const side = (on: boolean, label: string): React.JSX.Element => {
    const about = tip(on ? "after" : "before");
    return (
      <label data-tip={about["data-tip"]}>
        <input
          aria-describedby={about["aria-describedby"]}
          type="radio"
          name={compare}
          checked={bus.enabled === on}
          onChange={() => {
            edit(editValues({ "/hybridBus/enabled": on }));
          }}
        />
        {label}
      </label>
    );
  };

  return (
    <>
      <div className="fit-head">
        <h2 id={titleId}>Fit the drums</h2>
        <span
          role="radiogroup"
          aria-label="Before or after"
          className="segmented"
        >
          {side(false, "Before")}
          {side(true, "After")}
        </span>
        <button
          type="button"
          className={primary ? "primary" : undefined}
          {...matchButton}
          {...tip("match", matchButton["aria-describedby"])}
          onClick={() => {
            runMatch("fill");
          }}
        >
          Match to song
        </button>
      </div>
      {!keyTrack && (
        <p id={needsLoop}>Load a drum loop to match it to the guide.</p>
      )}
      {/* Shown for a job; a nudge is over before anyone could read it. */}
      <small id={why} hidden={loop.job === null}>
        Match to song can run when the drum loop command is done.
      </small>
      {match.state.kind === "running" && (
        <div>
          <p aria-live="polite">{PHASES[match.state.phase] ?? "Matching…"}</p>
          <ProgressBar label="Match progress" pct={match.state.pct} />
        </div>
      )}
      {match.state.kind === "failed" && (
        <ErrorNotice
          message={match.state.error.message}
          action={{
            label: "Try again",
            run: () => {
              runMatch(mode);
            },
            disabled: matchButton.disabled,
            describedBy: matchButton["aria-describedby"],
          }}
          report={{ projectId, mode, error: match.state.error }}
          details={match.state.error.details}
        />
      )}
      <FitControls
        doc={doc}
        bus={bus}
        keyTrackId={keyTrack?.id}
        heldBy={keyTrack ? undefined : needsLoop}
        edit={edit}
      />
      {keyTrack &&
        warnings.map((code) => (
          <div key={code} className="fit-note">
            <p role="status" className="warning">
              ⚠ {WARNINGS[code] ?? `Match to song reported "${code}".`}
            </p>
            {!ENDS.includes(code) && (
              <button
                type="button"
                aria-label={`Dismiss: ${WARNINGS[code] ?? code}`}
                onClick={() => {
                  kept.dismissed.add(from(code));
                  redraw((n) => n + 1);
                }}
              >
                Dismiss
              </button>
            )}
          </div>
        ))}
      {inputsChanged && (
        <div className="fit-note">
          <span role="status">ⓘ Inputs changed since last match</span>
          <button
            type="button"
            {...matchButton}
            onClick={() => {
              runMatch("fill");
            }}
          >
            Re-run
          </button>
        </div>
      )}
      <div className="all-settings">
        <button
          type="button"
          className="disclosure"
          aria-expanded={showsAll}
          aria-controls={showsAll ? settings : undefined}
          onClick={() => {
            kept.showsAll = !showsAll;
            setShowsAll(!showsAll);
          }}
        >
          {showsAll ? "Hide all settings" : "Show all settings"}
        </button>
        {showsAll && (
          <div id={settings} role="group" aria-label="All settings">
            <div className="fit-note">
              <button
                type="button"
                title="Also replaces the values you edited"
                {...matchButton}
                onClick={() => {
                  runMatch("reset");
                }}
              >
                Reset & Match
              </button>
              {bus.autoMatch && <small>✦ = set by Match to song</small>}
            </div>
            <Rows
              doc={doc}
              bus={bus}
              keyTrack={keyTrack}
              heldBy={keyTrack ? undefined : needsLoop}
              tracks={tracks}
              loop={loop}
              edit={edit}
            />
          </div>
        )}
      </div>
    </>
  );
}

export default function HybridBusPanel(props: PanelProps): React.JSX.Element {
  const { doc, projectId, store } = props;
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="fit">
      {doc.hybridBus ? (
        <Bus {...props} bus={doc.hybridBus} titleId={titleId} />
      ) : (
        <>
          <h2 id={titleId}>Fit the drums</h2>
          <SetUp projectId={projectId} store={store} />
        </>
      )}
    </section>
  );
}
