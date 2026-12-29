/** "All settings" of the Hybrid Bus (SPEC §5.3): a row per module of §4.8.13. */

import { useId } from "react";

import type {
  AutoMatchRecord,
  BusInsert,
  HybridBus,
  ProjectDocument,
  Track,
} from "../../../contracts/src/project";
import type { Edit } from "../documentStore";
import { ms, Nudge } from "../loop/DrumLoopSlot";
import type { DrumLoopCommands } from "../loop/useDrumLoop";
import { editValues, pointer, setByMatch, setMember } from "./busEdits";
import Control, { type Scale } from "./Control";
import type { MixTrack } from "./Mix";
import { clamp } from "./rules";
import { BUS } from "./scales";

/** Where "Set a low-pass" starts: in the middle of where cliffs are found (§4.8.13 step 3). */
const FIRST_LOW_PASS_HZ = 16_000;

const ROOMS: Record<HybridBus["room"]["irId"], string> = {
  "small-room-a": "Small Room A",
  "small-room-b": "Small Room B",
  booth: "Booth",
};

/** What every value of the panel is read from and written with. */
interface Values {
  doc: ProjectDocument;
  bus: HybridBus;
  edit: (change: Edit, gesture?: string) => void;
}

type InsertProps<Name extends keyof BusInsert> = Values & {
  /** The insert's JSON Pointer. */
  at: string;
  value: NonNullable<BusInsert[Name]>;
};

/** ✦ beside a value that Match to song set: one place in the document, or several together. */
export function Mark({
  doc,
  paths,
}: Pick<Values, "doc"> & { paths: string[] }): React.JSX.Element | null {
  if (!paths.every((path) => setByMatch(doc, path))) return null;
  return (
    <span
      role="img"
      aria-label="Set by Match to song"
      title="Set by Match to song"
      className="by-match"
    >
      ✦
    </span>
  );
}

function Row({
  label,
  off = false,
  children,
}: {
  label: string;
  off?: boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <div
      role="group"
      aria-label={label}
      className="bus-row"
      data-off={off || undefined}
    >
      {children}
    </div>
  );
}

/** A module's switch (its row's ●): off is an exact bypass (H5). */
function Toggle({
  label,
  path,
  on,
  heldBy,
  ...values
}: Values & {
  label: string;
  path: string;
  on: boolean;
  /** The id of what says why it is not available; without it, it is. */
  heldBy?: string;
}): React.JSX.Element {
  return (
    <span className="bus-value">
      <button
        type="button"
        aria-pressed={on}
        aria-label={label}
        disabled={heldBy !== undefined}
        aria-describedby={heldBy}
        onClick={() => {
          values.edit(editValues({ [path]: !on }));
        }}
      >
        {on ? "●" : "○"} {label}
      </button>
      <Mark {...values} paths={[path]} />
    </span>
  );
}

function Knob({
  text,
  label,
  path,
  scale,
  value,
  heldBy,
  ...values
}: Values & {
  text: string;
  label: string;
  path: string;
  scale: Scale;
  value: number | null;
  heldBy?: string;
}): React.JSX.Element {
  return (
    <span className="bus-value">
      <small>{text}</small>
      <Control
        label={label}
        scale={scale}
        value={value}
        disabled={heldBy !== undefined}
        describedBy={heldBy}
        onChange={(next, gesture) => {
          // A typed number is not held to the range by the control.
          const held = next === null ? null : clamp(next, scale);
          values.edit(editValues({ [path]: held }), gesture);
        }}
      />
      <Mark {...values} paths={[path]} />
    </span>
  );
}

function Members({
  bus,
  edit,
  tracks,
}: Values & { tracks: MixTrack[] }): React.JSX.Element {
  return (
    <Row label="Members">
      <strong>Members</strong>
      {tracks.map(({ id, name }) => (
        <label key={id}>
          <input
            type="checkbox"
            checked={bus.members.includes(id)}
            onChange={(event) => {
              edit(setMember(id, event.target.checked));
            }}
          />{" "}
          {name}
        </label>
      ))}
    </Row>
  );
}

function Timing({
  keyTrack,
  drumLoop,
  loop,
  ...values
}: Values & {
  keyTrack: Track;
  drumLoop: NonNullable<Track["drumLoop"]>;
  loop: DrumLoopCommands;
}): React.JSX.Element {
  const { align, nudgeMs } = drumLoop;
  const why = useId();
  const heldBy = loop.blocked === null ? undefined : why;
  const alternatives = (align?.alternatives ?? []).filter(
    (lag) => Math.abs(lag - (align?.lagSec ?? 0)) > 1e-9,
  );
  return (
    <Row label="Timing">
      <strong>Timing</strong>
      <span className="bus-value num">
        offset {ms(keyTrack.offsetSec, 1)}
        <Mark
          {...values}
          // The nudge is part of the placement: one taken back is still the user's.
          paths={[
            pointer("tracks", keyTrack.id, "offsetSec"),
            pointer("tracks", keyTrack.id, "drumLoop", "nudgeMs"),
          ]}
        />
      </span>
      {alternatives.length > 0 && (
        <span className="bus-value">
          <small>alt</small>
          {alternatives.map((lag) => (
            <button
              key={lag}
              type="button"
              aria-label={`Use lag ${ms(lag)}`}
              disabled={loop.job !== null || loop.blocked !== null}
              aria-describedby={heldBy}
              onClick={() => {
                loop.align(lag);
              }}
            >
              {ms(lag)}
            </button>
          ))}
        </span>
      )}
      <Nudge
        value={loop.pendingNudge ?? nudgeMs}
        onNudge={loop.nudge}
        heldBy={heldBy}
      />
      {/* New drums' own controls show the same words. */}
      <span id={why} hidden>
        {loop.blocked}
      </span>
    </Row>
  );
}

/** What was measured, and what to make of it. */
function swingWords({ swing, warnings }: AutoMatchRecord): {
  text: string;
  note?: string;
} {
  const { grid, guidePct, loopPct } = swing;
  const pct = (value: number | null): string =>
    value === null ? "not enough data" : `${String(Math.round(value))}%`;
  const text = `guide ${pct(guidePct)}${grid ? ` (${grid})` : ""} · loop ${pct(loopPct)}`;
  if (warnings.includes("swing-mismatch")) {
    const less = (loopPct ?? 0) < (guidePct ?? 0);
    return {
      text,
      note: `The loop swings ${less ? "less" : "more"} than the guide.`,
    };
  }
  return {
    text,
    note: warnings.includes("not-enough-onsets")
      ? "There are too few off-beat hits to compare the swing."
      : undefined,
  };
}

/** What the Swing row says, as information; the panel lists the others as warnings. */
export const SWING_CODES = ["swing-mismatch", "not-enough-onsets"];

function Swing({ record }: { record: AutoMatchRecord }): React.JSX.Element {
  const { text, note } = swingWords(record);
  return (
    <Row label="Swing">
      <strong>Swing</strong>
      <span className="num">{text}</span>
      {note && <small>{note}</small>}
    </Row>
  );
}

function Loudness({
  at,
  insert,
  ...values
}: Values & { at: string; insert: BusInsert }): React.JSX.Element {
  return (
    <Row label="Loudness">
      <strong>Loudness</strong>
      <Knob
        {...values}
        text="vs guide"
        label="Loudness gain"
        path={`${at}/autoGainDb`}
        scale={BUS.autoGainDb}
        value={insert.autoGainDb ?? 0}
      />
      <Knob
        {...values}
        text="Balance"
        label="Balance"
        path={`${at}/balanceDb`}
        scale={BUS.balanceDb}
        value={insert.balanceDb ?? 0}
      />
    </Row>
  );
}

function Tone({
  at,
  value: tone,
  ...values
}: InsertProps<"tone">): React.JSX.Element {
  return (
    <Row label="Tone" off={!tone.enabled}>
      <Toggle
        {...values}
        label="Tone"
        path={`${at}/enabled`}
        on={tone.enabled}
      />
      <Knob
        {...values}
        text="Low"
        label="Tone low"
        path={`${at}/lowGainDb`}
        scale={BUS.toneDb}
        value={tone.lowGainDb}
      />
      <Knob
        {...values}
        text="High"
        label="Tone high"
        path={`${at}/highGainDb`}
        scale={BUS.toneDb}
        value={tone.highGainDb}
      />
    </Row>
  );
}

function Bandwidth({
  at,
  value: bandwidth,
  ...values
}: InsertProps<"bandwidth">): React.JSX.Element {
  const { enabled, freqHz, slope } = bandwidth;
  const frequency = `${at}/freqHz`;
  const setFrequency = (hz: number | null): void => {
    values.edit(editValues({ [frequency]: hz }));
  };
  return (
    <Row label="Bandwidth" off={!enabled}>
      <Toggle
        {...values}
        label="Bandwidth"
        path={`${at}/enabled`}
        on={enabled}
      />
      {freqHz === null ? (
        <>
          <span className="bus-value">
            no low-pass
            <Mark {...values} paths={[frequency]} />
          </span>
          <button
            type="button"
            onClick={() => {
              setFrequency(FIRST_LOW_PASS_HZ);
            }}
          >
            Set a low-pass
          </button>
        </>
      ) : (
        <>
          <Knob
            {...values}
            text="LPF"
            label="Low-pass frequency"
            path={frequency}
            scale={BUS.lowPassHz}
            value={freqHz}
          />
          {setByMatch(values.doc, frequency) && (
            <small>(detected cliff in source)</small>
          )}
          <span className="bus-value">
            <select
              aria-label="Low-pass slope"
              value={slope}
              onChange={(event) => {
                values.edit(
                  editValues({
                    [`${at}/slope`]: event.target.value === "12" ? 12 : 24,
                  }),
                );
              }}
            >
              <option value={12}>12 dB/oct</option>
              <option value={24}>24 dB/oct</option>
            </select>
            <Mark {...values} paths={[`${at}/slope`]} />
          </span>
          <button
            type="button"
            onClick={() => {
              setFrequency(null);
            }}
          >
            Remove the low-pass
          </button>
        </>
      )}
    </Row>
  );
}

function Sat({
  at,
  value: sat,
  ...values
}: InsertProps<"sat">): React.JSX.Element {
  return (
    <Row label="Sat" off={!sat.enabled}>
      <Toggle {...values} label="Sat" path={`${at}/enabled`} on={sat.enabled} />
      <Knob
        {...values}
        text="Tape"
        label="Sat drive"
        path={`${at}/driveDb`}
        scale={BUS.satDriveDb}
        value={sat.driveDb}
      />
      <Knob
        {...values}
        text="Mix"
        label="Sat mix"
        path={`${at}/mixPct`}
        scale={BUS.satMixPct}
        value={sat.mixPct}
      />
    </Row>
  );
}

function Duck(values: Values & { heldBy?: string }): React.JSX.Element {
  const { duck } = values.bus;
  return (
    <Row label="Duck" off={!duck.enabled}>
      <Toggle
        {...values}
        label="Duck"
        path="/hybridBus/duck/enabled"
        on={duck.enabled}
      />
      <Knob
        {...values}
        text="Depth"
        label="Duck depth"
        path="/hybridBus/duck/depthDb"
        scale={BUS.duckDepthDb}
        value={duck.depthDb}
      />
      <Knob
        {...values}
        text="Below"
        label="Duck crossover"
        path="/hybridBus/duck/crossoverHz"
        scale={BUS.duckHz}
        value={duck.crossoverHz}
      />
      <Knob
        {...values}
        text="Release"
        label="Duck release"
        path="/hybridBus/duck/releaseMs"
        scale={BUS.duckReleaseMs}
        value={duck.releaseMs}
      />
      <Knob
        {...values}
        text="Look-ahead"
        label="Duck look-ahead"
        path="/hybridBus/duck/lookaheadMs"
        scale={BUS.duckLookaheadMs}
        value={duck.lookaheadMs}
      />
    </Row>
  );
}

function Room({
  tracks,
  ...values
}: Values & { tracks: MixTrack[] }): React.JSX.Element {
  const { room, members } = values.bus;
  return (
    <Row label="Room" off={!room.enabled}>
      <Toggle
        {...values}
        label="Room"
        path="/hybridBus/room/enabled"
        on={room.enabled}
      />
      <span className="bus-value">
        <select
          aria-label="Room type"
          value={room.irId}
          onChange={(event) => {
            values.edit(
              editValues({ "/hybridBus/room/irId": event.target.value }),
            );
          }}
        >
          {Object.entries(ROOMS).map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
        <Mark {...values} paths={["/hybridBus/room/irId"]} />
      </span>
      {tracks
        .filter(({ id }) => members.includes(id))
        .map(({ id, name }) => (
          <Knob
            key={id}
            {...values}
            text={`Send ${name}`}
            label={`Room send ${name}`}
            path={pointer("hybridBus", "room", "sends", id)}
            scale={BUS.sendDb}
            value={room.sends[id] ?? null}
          />
        ))}
      <Knob
        {...values}
        text="Return"
        label="Room return"
        path="/hybridBus/room/returnDb"
        scale={BUS.returnDb}
        value={room.returnDb}
      />
    </Row>
  );
}

function Glue(values: Values): React.JSX.Element {
  const { glue } = values.bus;
  return (
    <Row label="Glue" off={!glue.enabled}>
      <Toggle
        {...values}
        label="Glue"
        path="/hybridBus/glue/enabled"
        on={glue.enabled}
      />
      <Knob
        {...values}
        text="Ratio"
        label="Glue ratio"
        path="/hybridBus/glue/ratio"
        scale={BUS.ratio}
        value={glue.ratio}
      />
      <Knob
        {...values}
        text="Threshold"
        label="Glue threshold"
        path="/hybridBus/glue/thresholdDb"
        scale={BUS.thresholdDb}
        value={glue.thresholdDb}
      />
      <Knob
        {...values}
        text="Makeup"
        label="Glue makeup"
        path="/hybridBus/glue/makeupDb"
        scale={BUS.makeupDb}
        value={glue.makeupDb}
      />
      <Knob
        {...values}
        text="Knee"
        label="Glue knee"
        path="/hybridBus/glue/kneeDb"
        scale={BUS.kneeDb}
        value={glue.kneeDb}
      />
      <Knob
        {...values}
        text="Attack"
        label="Glue attack"
        path="/hybridBus/glue/attackMs"
        scale={BUS.glueAttackMs}
        value={glue.attackMs}
      />
      <Knob
        {...values}
        text="Release"
        label="Glue release"
        path="/hybridBus/glue/releaseMs"
        scale={BUS.glueReleaseMs}
        value={glue.releaseMs}
      />
      <Knob
        {...values}
        text="Mix"
        label="Glue mix"
        path="/hybridBus/glue/mixPct"
        scale={BUS.glueMixPct}
        value={glue.mixPct}
      />
    </Row>
  );
}

/** Every row the bus has something for; the key track's own ones need a key track. */
export default function Rows({
  keyTrack,
  tracks,
  loop,
  heldBy,
  ...values
}: Values & {
  keyTrack: Track | undefined;
  /** Set without a key track: the id of what says that a loop is needed. */
  heldBy?: string;
  tracks: MixTrack[];
  /** The Drum Loop slot's commands: the Timing row places the same loop. */
  loop: DrumLoopCommands;
}): React.JSX.Element {
  const { bus } = values;
  const insert = keyTrack && bus.inserts[keyTrack.id];
  const at = pointer("hybridBus", "inserts", keyTrack?.id ?? "");
  return (
    <>
      <Members {...values} tracks={tracks} />
      {keyTrack?.drumLoop && (
        <Timing
          {...values}
          keyTrack={keyTrack}
          drumLoop={keyTrack.drumLoop}
          loop={loop}
        />
      )}
      {keyTrack && bus.autoMatch && <Swing record={bus.autoMatch} />}
      {insert && <Loudness {...values} at={at} insert={insert} />}
      {insert?.tone && (
        <Tone {...values} at={`${at}/tone`} value={insert.tone} />
      )}
      {insert?.bandwidth && (
        <Bandwidth
          {...values}
          at={`${at}/bandwidth`}
          value={insert.bandwidth}
        />
      )}
      {insert?.sat && <Sat {...values} at={`${at}/sat`} value={insert.sat} />}
      <Duck {...values} heldBy={heldBy} />
      <Room {...values} tracks={tracks} />
      <Glue {...values} />
    </>
  );
}
