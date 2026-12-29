/**
 * "Shape the sound" (SPEC §5.3): four controls, each on one setting of the mastering chain, and
 * all of its settings behind "Show all settings".
 */

import { useId, useState } from "react";

import type { MasterChain } from "../../../contracts/src/project";
import Control, { type Scale } from "../mix/Control";
import { stored } from "./presets";
import {
  FLAT,
  held,
  SCALES,
  setLowShelf,
  setMovement,
  setTopEnd,
  setWarmth,
  setWidth,
  setWobble,
  type Change,
} from "./settings";
import { type TipKey } from "../tips";

/** What every value here is read from and written with. */
interface Values {
  master: MasterChain;
  edit: (change: Change, gesture?: string) => void;
}

/** Whether all settings show; kept while the app runs, as on Mix. */
let showedAll = false;

/** As on a launch. */
export function resetShape(): void {
  showedAll = false;
}

const OFF: (scale: Scale) => Scale = (scale) => ({
  ...scale,
  format: () => "Off",
});

function Main({
  name,
  about,
  help,
  scale,
  value,
  usual,
  on = true,
  set,
  edit,
}: {
  name: string;
  about: TipKey;
  help: string;
  scale: Scale;
  value: number;
  /** The sound's own value, for a double click. */
  usual: number;
  /** Whether its module is on, where moving the control does not switch it. */
  on?: boolean;
  set: (value: number) => Change;
  edit: Values["edit"];
}): React.JSX.Element {
  const more = useId();
  return (
    <div className="fit-control" data-tip={about} data-off={!on || undefined}>
      <span className="fit-name">
        <strong>{name}</strong>
      </span>
      <Control
        label={name}
        scale={{ ...scale, reset: usual }}
        value={value}
        describedBy={`tip-${about} ${more}`}
        onChange={(next, gesture) => {
          if (next !== null) edit(set(held(next, scale)), gesture);
        }}
      />
      <small id={more}>
        {on ? help : "Off. Its switch is under all settings."}
      </small>
    </div>
  );
}

function Four({ master, edit }: Values): React.JSX.Element {
  const usual = stored(master);
  const { wowFlutter, gainDrift } = master;
  return (
    <div className="fit-controls">
      <Main
        name="Warmth"
        about="warmth"
        help="Tape or tube color"
        scale={SCALES.driveDb}
        value={master.saturation.driveDb}
        usual={usual.saturation.driveDb}
        on={master.saturation.enabled}
        set={setWarmth}
        edit={edit}
      />
      <Main
        name="Wobble"
        about="wobble"
        help="Slow pitch drift, like a cassette"
        scale={wowFlutter.enabled ? SCALES.wowCents : OFF(SCALES.wowCents)}
        value={wowFlutter.enabled ? wowFlutter.wowCents : 0}
        usual={usual.wowFlutter.wowCents}
        set={setWobble}
        edit={edit}
      />
      <Main
        name="Width"
        about="width"
        help="Narrower or wider stereo"
        scale={SCALES.widthPct}
        value={master.stereo.widthPct}
        usual={usual.stereo.widthPct}
        on={master.stereo.enabled}
        set={setWidth}
        edit={edit}
      />
      <Main
        name="Movement"
        about="movement"
        help="Level breathes very slightly"
        scale={gainDrift.enabled ? SCALES.depthDb : OFF(SCALES.depthDb)}
        value={gainDrift.enabled ? gainDrift.depthDb : 0}
        usual={usual.gainDrift.depthDb}
        set={setMovement}
        edit={edit}
      />
      <Main
        name="Top end"
        about="top-end"
        help="Softer highs, like old tape"
        scale={
          (master.shelves?.highDb ?? 0) === 0
            ? OFF(SCALES.highShelfDb)
            : SCALES.highShelfDb
        }
        value={master.shelves?.highDb ?? 0}
        usual={usual.shelves?.highDb ?? 0}
        set={setTopEnd}
        edit={edit}
      />
    </div>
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

function Switch({
  name,
  label = name,
  on,
  set,
  edit,
}: {
  name: string;
  label?: string;
  on: boolean;
  set: (on: boolean) => Change;
  edit: Values["edit"];
}): React.JSX.Element {
  return (
    <button
      type="button"
      aria-pressed={on}
      aria-label={label}
      onClick={() => {
        edit(set(!on));
      }}
    >
      {on ? "●" : "○"} {name}
    </button>
  );
}

function Knob({
  text,
  label,
  scale,
  value,
  usual,
  describedBy,
  set,
  edit,
}: {
  text: string;
  label: string;
  scale: Scale;
  value: number;
  usual: number;
  describedBy?: string;
  set: (value: number) => Change;
  edit: Values["edit"];
}): React.JSX.Element {
  return (
    <span className="bus-value">
      <small>{text}</small>
      <Control
        label={label}
        scale={{ ...scale, reset: usual }}
        value={value}
        describedBy={describedBy}
        onChange={(next, gesture) => {
          if (next !== null) edit(set(held(next, scale)), gesture);
        }}
      />
    </span>
  );
}

const MAX_SEED = 2 ** 32 - 1;

/** Typed; it takes effect on Enter or on leaving the field. */
function Seed({
  value,
  onCommit,
}: {
  value: number;
  onCommit: (seed: number) => void;
}): React.JSX.Element {
  const [text, setText] = useState<string | null>(null);
  const commit = (): void => {
    const seed = Math.round(Number(text));
    if (text?.trim() && Number.isFinite(seed)) {
      onCommit(Math.min(MAX_SEED, Math.max(0, seed)));
    }
    setText(null);
  };
  return (
    <input
      className="num seed"
      type="text"
      inputMode="numeric"
      aria-label="Console tolerance seed"
      value={text ?? String(value)}
      onChange={(event) => {
        setText(event.target.value);
      }}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") commit();
        if (event.key === "Escape") setText(null);
      }}
    />
  );
}

function All({ master, edit }: Values): React.JSX.Element {
  const usual = stored(master);
  const dulls = useId();
  const { saturation, wowFlutter, stereo, gainDrift, limiter } = master;
  const { consoleTolerance } = stereo;
  const inSaturation =
    (patch: Partial<MasterChain["saturation"]>): Change =>
    (m) => ({ ...m, saturation: { ...m.saturation, ...patch } });
  const inWow =
    (patch: Partial<MasterChain["wowFlutter"]>): Change =>
    (m) => ({ ...m, wowFlutter: { ...m.wowFlutter, ...patch } });
  const inStereo =
    (patch: Partial<MasterChain["stereo"]>): Change =>
    (m) => ({ ...m, stereo: { ...m.stereo, ...patch } });
  const inConsole =
    (patch: Partial<typeof consoleTolerance>): Change =>
    (m) => ({
      ...m,
      stereo: {
        ...m.stereo,
        consoleTolerance: { ...m.stereo.consoleTolerance, ...patch },
      },
    });
  const inDrift =
    (patch: Partial<MasterChain["gainDrift"]>): Change =>
    (m) => ({ ...m, gainDrift: { ...m.gainDrift, ...patch } });
  const inLimiter =
    (patch: Partial<MasterChain["limiter"]>): Change =>
    (m) => ({ ...m, limiter: { ...m.limiter, ...patch } });

  return (
    <>
      <Row label="Input">
        <strong>Input</strong>
        <Knob
          text="Trim"
          label="Input trim"
          scale={SCALES.inputTrimDb}
          value={master.inputTrimDb}
          usual={usual.inputTrimDb}
          set={(inputTrimDb) => (m) => ({ ...m, inputTrimDb })}
          edit={edit}
        />
      </Row>
      <Row label="Saturation" off={!saturation.enabled}>
        <Switch
          name="Saturation"
          on={saturation.enabled}
          set={(enabled) => inSaturation({ enabled })}
          edit={edit}
        />
        <select
          aria-label="Saturation type"
          value={saturation.type}
          onChange={(event) => {
            const type = event.target.value === "tape" ? "tape" : "tube";
            edit(inSaturation({ type }));
          }}
        >
          <option value="tape">Tape</option>
          <option value="tube">Tube</option>
        </select>
        <Knob
          text="Drive"
          label="Saturation drive"
          scale={SCALES.driveDb}
          value={saturation.driveDb}
          usual={usual.saturation.driveDb}
          set={(driveDb) => inSaturation({ driveDb })}
          edit={edit}
        />
        <Knob
          text="Mix"
          label="Saturation mix"
          scale={SCALES.mixPct}
          value={saturation.mixPct}
          usual={usual.saturation.mixPct}
          set={(mixPct) => inSaturation({ mixPct })}
          edit={edit}
        />
        {saturation.type === "tape" && (
          <Knob
            text="Highs"
            label="Tape tone"
            scale={SCALES.toneDb}
            value={saturation.toneDb}
            usual={usual.saturation.toneDb}
            set={(toneDb) => inSaturation({ toneDb })}
            edit={edit}
          />
        )}
        <Switch
          name="Keep the level"
          on={saturation.autoGain}
          set={(autoGain) => inSaturation({ autoGain })}
          edit={edit}
        />
      </Row>
      <Row label="Shelves">
        <strong>Shelves</strong>
        <Knob
          text={`Low shelf, ${String(master.shelves?.lowHz ?? FLAT.lowHz)} Hz`}
          label="Low shelf"
          scale={SCALES.lowShelfDb}
          value={master.shelves?.lowDb ?? 0}
          usual={usual.shelves?.lowDb ?? 0}
          set={setLowShelf}
          edit={edit}
        />
      </Row>
      <Row label="Wow and flutter" off={!wowFlutter.enabled}>
        <Switch
          name="Wobble"
          on={wowFlutter.enabled}
          set={(enabled) => inWow({ enabled })}
          edit={edit}
        />
        <Knob
          text="Wow"
          label="Wow depth"
          scale={SCALES.wowCents}
          value={wowFlutter.wowCents}
          usual={usual.wowFlutter.wowCents}
          set={(wowCents) => inWow({ wowCents })}
          edit={edit}
        />
        <Knob
          text="Wow speed"
          label="Wow speed"
          scale={SCALES.wowHz}
          value={wowFlutter.wowHz}
          usual={usual.wowFlutter.wowHz}
          set={(wowHz) => inWow({ wowHz })}
          edit={edit}
        />
        <Knob
          text="Flutter"
          label="Flutter depth"
          scale={SCALES.flutterCents}
          value={wowFlutter.flutterCents}
          usual={usual.wowFlutter.flutterCents}
          set={(flutterCents) => inWow({ flutterCents })}
          edit={edit}
        />
        <Knob
          text="Flutter speed"
          label="Flutter speed"
          scale={SCALES.flutterHz}
          value={wowFlutter.flutterHz}
          usual={usual.wowFlutter.flutterHz}
          set={(flutterHz) => inWow({ flutterHz })}
          edit={edit}
        />
        <Knob
          text="Drift"
          label="Wow and flutter drift"
          scale={SCALES.drift}
          value={wowFlutter.drift}
          usual={usual.wowFlutter.drift}
          set={(drift) => inWow({ drift })}
          edit={edit}
        />
      </Row>
      <Row label="Stereo" off={!stereo.enabled}>
        <Switch
          name="Stereo"
          on={stereo.enabled}
          set={(enabled) => inStereo({ enabled })}
          edit={edit}
        />
        <Knob
          text="Width"
          label="Stereo width"
          scale={SCALES.widthPct}
          value={stereo.widthPct}
          usual={usual.stereo.widthPct}
          set={(widthPct) => inStereo({ widthPct })}
          edit={edit}
        />
        <Knob
          text="Left and right difference"
          label="Left and right difference"
          scale={SCALES.asymDb}
          value={stereo.asymDb}
          usual={usual.stereo.asymDb}
          set={(asymDb) => inStereo({ asymDb })}
          edit={edit}
        />
        <Knob
          text="Left/right delay"
          label="Left/right delay"
          scale={SCALES.asymDelaySamples}
          value={stereo.asymDelaySamples}
          usual={usual.stereo.asymDelaySamples}
          describedBy={dulls}
          set={(asymDelaySamples) => inStereo({ asymDelaySamples })}
          edit={edit}
        />
        <small id={dulls}>Dulls the treble in mono.</small>
      </Row>
      <Row
        label="Console tolerance"
        off={!stereo.enabled || !consoleTolerance.enabled}
      >
        <Switch
          name="Console"
          label="Console tolerance"
          on={consoleTolerance.enabled}
          set={(enabled) => inConsole({ enabled })}
          edit={edit}
        />
        <Knob
          text="Amount"
          label="Console tolerance amount"
          scale={SCALES.amountPct}
          value={consoleTolerance.amountPct}
          usual={usual.stereo.consoleTolerance.amountPct}
          set={(amountPct) => inConsole({ amountPct })}
          edit={edit}
        />
        <span className="bus-value">
          <small>Seed</small>
          <Seed
            value={consoleTolerance.seed}
            onCommit={(seed) => {
              edit(inConsole({ seed }));
            }}
          />
        </span>
        <button
          type="button"
          disabled={!consoleTolerance.enabled}
          title="Another console: other small differences between left and right"
          onClick={() => {
            const seed = Math.floor(Math.random() * (MAX_SEED + 1));
            edit(inConsole({ seed }));
          }}
        >
          Re-roll
        </button>
        {!stereo.enabled && <small>Works while Stereo is on.</small>}
      </Row>
      <Row label="Movement" off={!gainDrift.enabled}>
        <Switch
          name="Movement"
          on={gainDrift.enabled}
          set={(enabled) => inDrift({ enabled })}
          edit={edit}
        />
        <Knob
          text="Depth"
          label="Movement depth"
          scale={SCALES.depthDb}
          value={gainDrift.depthDb}
          usual={usual.gainDrift.depthDb}
          set={(depthDb) => inDrift({ depthDb })}
          edit={edit}
        />
        <Knob
          text="Speed"
          label="Movement speed"
          scale={SCALES.periodSec}
          value={gainDrift.periodSec}
          usual={usual.gainDrift.periodSec}
          set={(periodSec) => inDrift({ periodSec })}
          edit={edit}
        />
      </Row>
      <Row label="Limiter">
        <strong>Limiter</strong>
        <Knob
          text="Ceiling"
          label="Limiter ceiling"
          scale={SCALES.ceilingDbtp}
          value={limiter.ceilingDbtp}
          usual={usual.limiter.ceilingDbtp}
          set={(ceilingDbtp) => inLimiter({ ceilingDbtp })}
          edit={edit}
        />
        <Knob
          text="Release"
          label="Limiter release"
          scale={SCALES.releaseMs}
          value={limiter.releaseMs}
          usual={usual.limiter.releaseMs}
          set={(releaseMs) => inLimiter({ releaseMs })}
          edit={edit}
        />
      </Row>
    </>
  );
}

export default function Shape(values: Values): React.JSX.Element {
  const title = useId();
  const all = useId();
  const [showsAll, setShowsAll] = useState(showedAll);
  return (
    <section aria-labelledby={title} className="fit">
      <h2 id={title}>Shape the sound</h2>
      <Four {...values} />
      <div className="all-settings">
        <button
          type="button"
          className="disclosure"
          aria-expanded={showsAll}
          aria-controls={showsAll ? all : undefined}
          onClick={() => {
            showedAll = !showsAll;
            setShowsAll(!showsAll);
          }}
        >
          {showsAll ? "Hide details" : "Show all settings"}
        </button>
        {showsAll && (
          <div id={all} role="group" aria-label="All settings">
            <All {...values} />
          </div>
        )}
      </div>
    </section>
  );
}
