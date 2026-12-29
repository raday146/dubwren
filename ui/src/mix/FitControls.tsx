/**
 * The four controls of "Fit the drums" (SPEC §5.3). Each edits exactly one field of the Hybrid Bus,
 * the same one as its row under "Show all settings", so undo, ✦ and `touched` are the same too.
 */

import { useId } from "react";

import type {
  HybridBus,
  ProjectDocument,
} from "../../../contracts/src/project";
import type { Edit } from "../documentStore";
import { WORDS } from "../words";
import { editValues, pointer } from "./busEdits";
import Control, { type Scale } from "./Control";
import { Mark } from "./HybridBusRows";
import { clamp } from "./rules";
import { BUS, TONE } from "./scales";
import { type TipKey } from "../tips";

function Fit({
  doc,
  name,
  about,
  help,
  path,
  scale,
  value,
  on = true,
  heldBy,
  edit,
}: {
  doc: ProjectDocument;
  name: string;
  about: TipKey;
  /** What it does, in a few words. */
  help: string;
  path: string;
  scale: Scale;
  value: number;
  /** Whether its module is on; moving the control does not switch it. */
  on?: boolean;
  /** The id of what says why it is not available; without it, it is. */
  heldBy: string | undefined;
  edit: (change: Edit, gesture?: string) => void;
}): React.JSX.Element {
  const more = useId();
  return (
    <div
      className="fit-control"
      data-tip={about}
      data-off={!on || heldBy !== undefined || undefined}
    >
      <span className="fit-name">
        <strong>{name}</strong>
        <Mark doc={doc} paths={[path]} />
      </span>
      <Control
        label={name}
        scale={scale}
        value={value}
        disabled={heldBy !== undefined}
        describedBy={`tip-${about} ${heldBy ?? more}`}
        onChange={(next, gesture) => {
          // A typed number is not held to the range by the control.
          if (next === null) return;
          edit(editValues({ [path]: clamp(next, scale) }), gesture);
        }}
      />
      <small id={more}>
        {on ? help : "Off. Its switch is under all settings."}
      </small>
    </div>
  );
}

export default function FitControls({
  doc,
  bus,
  keyTrackId,
  heldBy,
  edit,
}: {
  doc: ProjectDocument;
  bus: HybridBus;
  /** The drum loop; without it, all but Glue wait for one. */
  keyTrackId: string | undefined;
  /** Set without a loop: the id of what says that one is needed. */
  heldBy: string | undefined;
  edit: (change: Edit, gesture?: string) => void;
}): React.JSX.Element {
  const insert = keyTrackId === undefined ? undefined : bus.inserts[keyTrackId];
  const at = pointer("hybridBus", "inserts", keyTrackId ?? "");
  const shared = { doc, edit };
  return (
    <div className="fit-controls">
      <Fit
        {...shared}
        name="Level"
        about="level"
        help="The new drums against the old ones"
        path={`${at}/autoGainDb`}
        scale={BUS.autoGainDb}
        value={insert?.autoGainDb ?? 0}
        heldBy={heldBy}
      />
      <Fit
        {...shared}
        name="Tone"
        about="tone"
        help="Closer to the song's sound"
        path={`${at}/tone/highGainDb`}
        scale={TONE}
        value={insert?.tone?.highGainDb ?? 0}
        on={insert?.tone?.enabled ?? true}
        heldBy={heldBy}
      />
      <Fit
        {...shared}
        name={WORDS.duckDepth}
        about="make-room"
        help="The song's bass steps back on each kick"
        path="/hybridBus/duck/depthDb"
        scale={BUS.duckDepthDb}
        value={bus.duck.depthDb}
        on={bus.duck.enabled}
        heldBy={heldBy}
      />
      <Fit
        {...shared}
        name="Glue"
        about="glue"
        help="Drums and song move as one recording"
        path="/hybridBus/glue/mixPct"
        scale={BUS.glueMixPct}
        value={bus.glue.mixPct}
        on={bus.glue.enabled}
        heldBy={undefined}
      />
    </div>
  );
}
