/**
 * The Drum Loop slot (SPEC §4.8.14, §5.3): the drop-in drum layer's controls, as the New drums row
 * of Split and of Mix opens them. It loads and aligns the loop, nudges it, switches `Guide | Loop`
 * and draws the loop's own waveform. The document is the core's to write; this only asks, and reads it back.
 */

import { useId, useMemo } from "react";

import type { ProjectDocument, Track } from "../../../contracts/src/project";
import type { DocumentStore } from "../documentStore";
import ErrorNotice from "../ErrorNotice";
import { fileSeconds } from "../mix/rules";
import type { TrackFile } from "../prep/types";
import ProgressBar from "../ProgressBar";
import { RANK } from "../primary";
import type { Transport } from "../usePlayback";
import { Waveform } from "../Waveform";
import { WORDS } from "../words";
import {
  alignBadge,
  findLoop,
  nudgeStep,
  NUDGE_LIMIT_MS,
  slotState,
  type Job,
  type Side,
  type SlotState,
} from "./drumLoop";
import {
  TEMPO_BLOCKED,
  type DrumLoopCommands,
  type LoopError,
} from "./useDrumLoop";
import { tip } from "../tips";

/** `Guide | Loop`: what is heard, and how a screen switches it. */
export interface AB {
  value: Side | null;
  set: (side: Side) => void;
}

const signed = (n: number): string => `${n > 0 ? "+" : ""}${String(n)}`;
export const ms = (sec: number, decimals = 0): string => {
  const value = (sec * 1000).toFixed(decimals);
  return `${Number(value) > 0 ? "+" : ""}${value} ms`;
};

export const STATE_WORDS: Record<SlotState, string> = {
  empty: "empty",
  loading: "loading",
  loaded: "not aligned",
  aligning: "aligning",
  aligned: "aligned",
  uncertain: "not aligned reliably",
};

/** The loop's tempo against the project's, as a reader wants it: "92.4 BPM · 0.4% off". */
function tempoBadge(
  loopBpm: number | undefined,
  projectBpm: number | null,
): string | null {
  if (loopBpm === undefined) return null;
  const bpm = `${String(Math.round(loopBpm * 10) / 10)} BPM`;
  if (projectBpm === null) return bpm;
  const off = (Math.abs(loopBpm / projectBpm - 1) * 100).toFixed(1);
  return `${bpm} · ${off}% off`;
}

function GuideOrLoop({ ab }: { ab: AB }): React.JSX.Element {
  const group = useId();
  const option = (side: Side, label: string): React.JSX.Element => {
    const about = tip(side === "guide" ? "ab-guide" : "ab-loop");
    return (
      <label data-tip={about["data-tip"]}>
        <input
          aria-describedby={about["aria-describedby"]}
          type="radio"
          name={group}
          checked={ab.value === side}
          onChange={() => {
            ab.set(side);
          }}
        />
        {label}
      </label>
    );
  };
  return (
    <span role="radiogroup" aria-label="Guide or loop" className="segmented">
      {option("guide", "Guide")}
      {option("loop", "Loop")}
    </span>
  );
}

/** ±50 ms in 1 ms steps, ⇧ for 10 ms (§4.8.14): a spin button, since it is a value to step. */
export function Nudge({
  value,
  onNudge,
  heldBy,
}: {
  value: number;
  onNudge: (ms: number) => void;
  /** The id of what says why the nudge has to wait; without it, it does not. */
  heldBy?: string;
}): React.JSX.Element {
  const held = { disabled: heldBy !== undefined };
  const step = (direction: 1 | -1, shift: boolean): void => {
    if (heldBy === undefined) onNudge(value + nudgeStep(direction, shift));
  };
  return (
    <span className="nudge">
      <button
        type="button"
        {...held}
        {...tip("nudge-earlier", heldBy)}
        aria-label="Nudge 1 ms earlier"
        onClick={(event) => {
          step(-1, event.shiftKey);
        }}
      >
        ◂
      </button>
      <span
        role="spinbutton"
        tabIndex={0}
        aria-label="Loop nudge"
        aria-disabled={held.disabled || undefined}
        {...tip("nudge", heldBy)}
        aria-valuemin={-NUDGE_LIMIT_MS}
        aria-valuemax={NUDGE_LIMIT_MS}
        aria-valuenow={value}
        aria-valuetext={`${signed(value)} ms`}
        className="num"
        onKeyDown={(event) => {
          if (event.metaKey || event.ctrlKey || event.altKey) return;
          const direction = {
            ArrowRight: 1,
            ArrowUp: 1,
            ArrowLeft: -1,
            ArrowDown: -1,
          }[event.key] as 1 | -1 | undefined;
          if (!direction) return;
          event.preventDefault();
          step(direction, event.shiftKey);
        }}
      >
        {signed(value)} ms
      </span>
      <button
        type="button"
        {...held}
        {...tip("nudge-later", heldBy)}
        aria-label="Nudge 1 ms later"
        onClick={(event) => {
          step(1, event.shiftKey);
        }}
      >
        ▸
      </button>
      <button
        type="button"
        {...held}
        aria-label="Reset nudge"
        disabled={held.disabled || value === 0}
        onClick={() => {
          onNudge(0);
        }}
      >
        0
      </button>
    </span>
  );
}

/**
 * The loop's own waveform, with the playhead where the loop is in its lap: the transport's
 * position inside the loop, not the song's.
 */
export function LoopWave({
  file,
  track: { loop, offsetSec },
  periodSec,
  transport,
}: {
  file: TrackFile;
  track: Track;
  periodSec: number | null;
  transport: Transport;
}): React.JSX.Element {
  const startSec = loop.startSec ?? 0;
  const lap = useMemo<Transport>(() => {
    const period = periodSec ?? fileSeconds(file);
    return {
      duration: fileSeconds(file),
      watch: (watcher) =>
        transport.watch((at) => {
          // Before the loop starts the playhead waits at its start.
          const into = at - offsetSec;
          watcher(into <= 0 ? 0 : startSec + (into % period));
        }),
      seek: (inFile) => {
        transport.seek(
          offsetSec + Math.min(Math.max(inFile - startSec, 0), period),
        );
      },
    };
  }, [file, startSec, periodSec, offsetSec, transport]);
  return <Waveform track={file} name={WORDS.drumLoop} transport={lap} />;
}

export interface SlotProps {
  projectId: string;
  doc: ProjectDocument | null;
  store: DocumentStore;
  /** The loop's own file, for its waveform. */
  file: TrackFile | null;
  /** The seam-treated loop's period, once it is built. */
  periodSec?: number | null;
  transport: Transport | null;
  ab: AB | null;
}

/** A running load or alignment. */
export function LoopProgress({
  job,
  progress,
}: Pick<DrumLoopCommands, "progress"> & {
  job: NonNullable<Job>;
}): React.JSX.Element {
  return (
    <>
      <p aria-live="polite">
        {job === "loading" ? "Loading the loop…" : "Aligning…"}
      </p>
      <ProgressBar label="Loop progress" pct={progress?.pct ?? 0} />
    </>
  );
}

/** The badge of a load that was refused for its tempo. */
export function TempoOff({
  error,
}: Pick<DrumLoopCommands, "error">): React.JSX.Element | null {
  return error?.code === TEMPO_BLOCKED ? (
    <span className="badge">Tempo off</span>
  ) : null;
}

/** What went wrong with the loop, and the one thing to do about it. */
export function LoopProblem({
  projectId,
  error,
  held = false,
  heldBy,
}: {
  projectId: string;
  error: LoopError;
  held?: boolean;
  /** The id of what says why it has to wait. */
  heldBy?: string;
}): React.JSX.Element {
  return (
    <ErrorNotice
      rank={RANK.jobError}
      message={error.message}
      action={{ ...error.action, disabled: held, describedBy: heldBy }}
      report={{ projectId, error }}
      details={error.details}
    />
  );
}

export function DrumLoopSlotView({
  projectId,
  doc,
  commands,
  file,
  periodSec,
  transport,
  ab,
  onRow = false,
}: Omit<SlotProps, "store"> & {
  commands: DrumLoopCommands;
  /** The row shows the loop's name, state and waveform itself. */
  onRow?: boolean;
}): React.JSX.Element {
  const track = findLoop(doc);
  const loop = track?.drumLoop;
  const { job, progress, error, info, blocked, pendingNudge } = commands;
  const why = useId();
  const heldBy = blocked === null ? undefined : why;
  const state = slotState(track, job, {
    touched: doc?.hybridBus?.touched,
    uncertainAt: commands.uncertainAt,
  });
  const badge = alignBadge(loop?.align ?? null);
  const projectBpm = doc?.bpm.value ?? null;
  const tempo = tempoBadge(loop?.loopBpm, projectBpm);
  const busy = job !== null;
  const held = {
    disabled: busy || blocked !== null,
    "aria-describedby": heldBy,
  };

  return (
    <section
      aria-label={`${WORDS.drumLoop} controls`}
      className="drum-loop"
      data-state={state}
    >
      <div className="drum-loop-head">
        {!onRow && (
          <>
            {track && <span>{track.name}</span>}
            <span className="drum-loop-state">{STATE_WORDS[state]}</span>
          </>
        )}
        {tempo && <span className="badge num">{tempo}</span>}
        <TempoOff error={error} />
        {badge && !busy && state !== "uncertain" && (
          <span className="badge num">{badge}</span>
        )}
        <button type="button" {...held} onClick={commands.load}>
          Load loop…
        </button>
        {loop && (
          <>
            <button
              type="button"
              {...held}
              onClick={() => {
                commands.align();
              }}
            >
              Auto-align
            </button>
            {ab && <GuideOrLoop ab={ab} />}
            <Nudge
              value={pendingNudge ?? loop.nudgeMs}
              onNudge={commands.nudge}
              heldBy={heldBy}
            />
            <button type="button" {...held} onClick={commands.clear}>
              Remove loop
            </button>
          </>
        )}
      </div>
      {blocked && <small id={why}>{blocked}</small>}
      {job && <LoopProgress job={job} progress={progress} />}
      {state === "uncertain" && loop?.align && (
        <div role="status">
          <p>Couldn't lock reliably, check by ear</p>
          <ul className="drum-loop-picks">
            {loop.align.alternatives.slice(0, 3).map((lag) => (
              <li key={lag}>
                <button
                  type="button"
                  {...held}
                  aria-label={`Use lag ${ms(lag)}`}
                  onClick={() => {
                    commands.align(lag);
                  }}
                >
                  {ms(lag)}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {info?.warnings.map((warning) => (
        <p key={warning} role="status">
          {warning}
        </p>
      ))}
      {error && (
        <LoopProblem
          projectId={projectId}
          error={error}
          held={blocked !== null}
          heldBy={heldBy}
        />
      )}
      {!onRow && track && file && transport && (
        <LoopWave
          file={file}
          track={track}
          periodSec={periodSec ?? null}
          transport={transport}
        />
      )}
    </section>
  );
}
