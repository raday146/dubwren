/** The channel strips and Output (SPEC §5.3). */

import { useId, useState } from "react";

import LevelMeter from "../prep/LevelMeter";
import { VariantToggle } from "../prep/PrepTracks";
import type { Track } from "../../../contracts/src/project";
import type { Playback } from "../usePlayback";
import { WORDS } from "../words";
import Control from "./Control";
import type { MixTrack } from "./Mix";
import { CorrelationMeter, MonitorControl } from "./MonitorPanel";
import { FADER, HPF, LPF, PAN, TRIM } from "./scales";
import { tip, type TipKey } from "../tips";

/** A Low cut above this takes away more than rumble. */
const CUTS_A_LOT_HZ = 300;

/** A cut: its switch, which says the frequency while it is on, and then the frequency to set. */
function Filter({
  track,
  label,
  value,
  scale,
  note,
  about,
  onChange,
}: {
  track: MixTrack;
  label: string;
  value: Track["hpf"];
  scale: typeof HPF;
  note?: string | false;
  about: TipKey;
  onChange: (value: Track["hpf"], gesture?: string) => void;
}): React.JSX.Element {
  const { enabled, freqHz } = value;
  return (
    <div className="filter">
      <button
        type="button"
        className="cut"
        {...tip(about)}
        aria-pressed={enabled}
        onClick={() => {
          onChange({ ...value, enabled: !enabled });
        }}
      >
        {label} {enabled ? scale.format(freqHz) : "off"}
      </button>
      {enabled && (
        <Control
          label={`${track.name} ${label.toLowerCase()} frequency`}
          scale={scale}
          value={freqHz}
          onChange={(next, gesture) => {
            onChange({ enabled, freqHz: next ?? scale.reset }, gesture);
          }}
        />
      )}
      {enabled && note && <small>{note}</small>}
    </div>
  );
}

export function ChannelStrip({
  track,
  watchLevel,
  onEdit,
  onVariant,
}: {
  track: MixTrack;
  watchLevel: Playback["watchLevel"];
  onEdit: (id: string, patch: Partial<Track>, gesture?: string) => void;
  onVariant: (id: string, variant: Track["variant"], alt: boolean) => void;
}): React.JSX.Element {
  const { id, name, settings } = track;
  const [more, setMore] = useState(false);
  const panel = useId();
  const set = (patch: Partial<Track>, gesture?: string): void => {
    onEdit(id, patch, gesture);
  };
  return (
    <div
      role="group"
      className="strip"
      aria-label={name}
      aria-keyshortcuts="M S"
      data-track={id}
      data-stem={track.stem}
      data-silent={track.silenced ?? undefined}
      tabIndex={0}
      // WebKit focuses nothing on a click of a button, so the strip takes the focus itself.
      onClick={(event) => {
        const own = (event.target as Element).closest('[role="slider"], input');
        if (event.detail > 0 && !own) {
          event.currentTarget.focus({ preventScroll: true });
        }
      }}
    >
      <strong title={name}>{name}</strong>
      <Filter
        track={track}
        label={WORDS.highPass}
        about="low-cut"
        value={settings.hpf}
        scale={HPF}
        note={settings.hpf.freqHz > CUTS_A_LOT_HZ && "Cuts a lot"}
        onChange={(hpf, gesture) => {
          set({ hpf }, gesture);
        }}
      />
      <Filter
        track={track}
        label={WORDS.lowPass}
        about="high-cut"
        value={settings.lpf}
        scale={LPF}
        onChange={(lpf, gesture) => {
          set({ lpf }, gesture);
        }}
      />
      <span className="pan">
        <span aria-hidden="true">Pan</span>
        <Control
          label={`${name} pan`}
          scale={PAN}
          value={settings.pan}
          onChange={(pan, gesture) => {
            set({ pan: pan ?? 0 }, gesture);
          }}
        />
      </span>
      <div className="fader-and-meter">
        <Control
          label={`${name} fader`}
          scale={FADER}
          value={settings.faderDb}
          vertical
          onChange={(faderDb, gesture) => {
            set({ faderDb }, gesture);
          }}
        />
        <LevelMeter id={id} name={name} watch={watchLevel} />
      </div>
      <button
        type="button"
        className="disclosure"
        aria-label={`More for ${name}`}
        aria-expanded={more}
        aria-controls={more ? panel : undefined}
        onClick={() => {
          setMore(!more);
        }}
      >
        More
      </button>
      {more && (
        <div id={panel} className="strip-more">
          {track.row && (
            <VariantToggle
              track={track.row}
              variant={settings.variant}
              name={name}
              onChange={(variant, alt) => {
                onVariant(id, variant, alt);
              }}
            />
          )}
          <span aria-hidden="true">Trim</span>
          <Control
            label={`${name} trim`}
            scale={TRIM}
            value={settings.trimDb}
            onChange={(trimDb, gesture) => {
              set({ trimDb: trimDb ?? 0 }, gesture);
            }}
          />
        </div>
      )}
    </div>
  );
}

/**
 * Peak, RMS and correlation of the program, then the monitor section they feed (§4.7.6). There is
 * no live LUFS (§4.7.3).
 */
export function Output({
  watchLevel,
}: {
  watchLevel: Playback["watchLevel"];
}): React.JSX.Element {
  return (
    <div role="group" className="output" aria-label="Mix output">
      <strong>Mix output</strong>
      <LevelMeter id="master" name="Output" watch={watchLevel} readout />
      <CorrelationMeter watch={watchLevel} />
      <MonitorControl />
    </div>
  );
}
