/**
 * Split's New drums row (SPEC §4.8.14, §5.3), under Old drums: a drop area while it is empty, then
 * the loop's name, state and waveform, with its controls, badges and errors behind "Adjust".
 */

import { useId, useRef } from "react";

import type { ProjectDocument, Track } from "../../../contracts/src/project";
import { dialogOpen } from "../keys";
import { useLayerDrop } from "../mix/useLayerDrop";
import { WORDS } from "../words";
import { AdjustButton, useAdjust } from "./Adjust";
import {
  DrumLoopSlotView,
  LoopProblem,
  LoopProgress,
  LoopWave,
  STATE_WORDS,
  TempoOff,
  type SlotProps,
} from "./DrumLoopSlot";
import { findLoop, loopRange, slotState, type SlotState } from "./drumLoop";
import { useDrumLoop, type DrumLoopCommands } from "./useDrumLoop";

const NAME = WORDS.drumLoop;

function DropArea({
  bpm,
  commands,
}: {
  bpm: number | null;
  commands: DrumLoopCommands;
}): React.JSX.Element {
  const area = useRef<HTMLDivElement>(null);
  const busy = commands.job !== null;
  const over = useLayerDrop(area, (path) => {
    if (!busy && !dialogOpen()) commands.loadFile(path);
  });
  const tempo = loopTempo(bpm);
  return (
    <div
      ref={area}
      className="loop-drop"
      data-over={(over && !busy) || undefined}
    >
      <span>
        Drop a drum loop here.
        {tempo && ` It should be ${tempo}.`}
      </span>
      <button type="button" disabled={busy} onClick={commands.load}>
        Choose a file
      </button>
    </div>
  );
}

/** The tempo a loop may have, for the row that has none yet; `null` without a tempo. */
export function loopTempo(bpm: number | null): string | null {
  if (bpm === null) return null;
  const { from, to } = loopRange(bpm);
  return `${from.toFixed(1)} to ${to.toFixed(1)} BPM`;
}

/** The loop's track and state, and whether its controls are open, on Split's row and on Mix's. */
export function useLoopRow(
  doc: ProjectDocument | null,
  { job, error, info, uncertainAt }: DrumLoopCommands,
  /** Something else on the row that opens the controls. */
  other: string | null = null,
): {
  track: Track | null;
  state: SlotState;
  open: boolean;
  toggle: () => void;
} {
  const track = findLoop(doc);
  const state = slotState(track, job, {
    touched: doc?.hybridBus?.touched,
    uncertainAt,
  });
  // An error, a warning of the load or an uncertain alignment.
  const adjust = useAdjust(
    error ??
      (info?.warnings.length ? info : null) ??
      (state === "uncertain" ? state : null) ??
      other,
  );
  return { track, state, ...adjust };
}

/** Under a row that has no loop yet: a load that runs, or why one was refused. */
export function EmptyMore({
  projectId,
  commands: { job, progress, error },
}: {
  projectId: string;
  commands: DrumLoopCommands;
}): React.JSX.Element {
  return (
    <>
      {job && (
        <div className="row-more">
          <LoopProgress job={job} progress={progress} />
        </div>
      )}
      {error && (
        <div className="row-more">
          <TempoOff error={error} />
          <LoopProblem projectId={projectId} error={error} />
        </div>
      )}
    </>
  );
}

export default function NewDrumsRow({
  store,
  ...slot
}: SlotProps): React.JSX.Element {
  const { projectId, doc } = slot;
  const commands = useDrumLoop(projectId, store);
  const panel = useId();
  const { track, state, open, toggle } = useLoopRow(doc, commands);

  if (!track) {
    return (
      <>
        <div className="row-name">
          <strong>{NAME}</strong>
          <small>{commands.job ? "Loading" : "Nothing here yet"}</small>
        </div>
        <DropArea bpm={doc?.bpm.value ?? null} commands={commands} />
        <EmptyMore projectId={projectId} commands={commands} />
      </>
    );
  }
  return (
    <>
      <div className="row-name">
        <strong>{NAME}</strong>
        <small>{track.name}</small>
      </div>
      <AdjustButton name={NAME} open={open} panel={panel} onToggle={toggle} />
      <span className="drum-loop-state">{STATE_WORDS[state]}</span>
      {slot.file && slot.transport && (
        <LoopWave
          file={slot.file}
          track={track}
          periodSec={slot.periodSec ?? null}
          transport={slot.transport}
        />
      )}
      {open && (
        <div id={panel} className="row-more">
          <DrumLoopSlotView {...slot} commands={commands} onRow />
        </div>
      )}
    </>
  );
}
