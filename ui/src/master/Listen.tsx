/** The Master screen's transport, waveform with the marked 30 seconds, and compare (SPEC §4.7.3). */

import { useId, useRef } from "react";

import ErrorNotice from "../ErrorNotice";
import { formatDuration } from "../format";
import { CorrelationMeter, MonitorControl } from "../mix/MonitorPanel";
import { clamp, fileSeconds } from "../mix/rules";
import LevelMeter from "../prep/LevelMeter";
import { PlayAndStop, Position } from "../prep/PrepTracks";
import type { TrackFile } from "../prep/types";
import ProgressBar from "../ProgressBar";
import { Waveform } from "../Waveform";
import { WORDS } from "../words";
import { signed } from "./checks";
import {
  PREVIEW_SEC,
  type Compare,
  type ExactPreview,
  type MasterPlayback,
} from "./useMasterPlayback";
import { tip } from "../tips";

/** A press that moves less than this is a click: it moves the playhead, not the marker. */
const CLICK_PX = 4;

const share = (part: number, whole: number): string =>
  `${String(whole > 0 ? (part / whole) * 100 : 0)}%`;

function Marker({ playback }: { playback: MasterPlayback }): React.JSX.Element {
  const { marker, setMarker, transport } = playback;
  const { duration } = transport;
  const { startSec, endSec } = marker;
  const last = Math.max(0, duration - (endSec - startSec));
  const drag = useRef<{ x: number; from: number; moved: boolean } | null>(null);
  const at = (event: React.PointerEvent): { x: number; perPx: number } => {
    const box = event.currentTarget.parentElement?.getBoundingClientRect();
    return box?.width
      ? { x: event.clientX - box.left, perPx: duration / box.width }
      : { x: 0, perPx: 0 };
  };
  return (
    <div
      role="slider"
      tabIndex={0}
      className="marker"
      aria-label={`Marked ${String(PREVIEW_SEC)} seconds`}
      aria-valuemin={0}
      aria-valuemax={last}
      aria-valuenow={startSec}
      aria-valuetext={`${formatDuration(startSec)} to ${formatDuration(endSec)}`}
      title="Drag to mark another part"
      style={{
        left: share(startSec, duration),
        width: share(endSec - startSec, duration),
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.focus({ preventScroll: true });
        event.currentTarget.setPointerCapture?.(event.pointerId);
        drag.current = { x: at(event).x, from: startSec, moved: false };
      }}
      onPointerMove={(event) => {
        const held = drag.current;
        if (!held) return;
        const { x, perPx } = at(event);
        held.moved ||= Math.abs(x - held.x) >= CLICK_PX;
        if (held.moved) setMarker(held.from + (x - held.x) * perPx);
      }}
      onPointerUp={(event) => {
        const { x, perPx } = at(event);
        if (drag.current && !drag.current.moved) transport.seek(x * perPx);
        drag.current = null;
      }}
      onPointerCancel={() => {
        drag.current = null;
      }}
      onKeyDown={(event) => {
        if (event.metaKey || event.ctrlKey || event.altKey) return;
        const to = {
          ArrowLeft: startSec - 1,
          ArrowDown: startSec - 1,
          ArrowRight: startSec + 1,
          ArrowUp: startSec + 1,
          PageDown: startSec - 10,
          PageUp: startSec + 10,
          Home: 0,
          End: last,
        }[event.key];
        if (to === undefined) return;
        event.preventDefault();
        setMarker(clamp(to, { min: 0, max: last }));
      }}
    >
      <span aria-hidden="true">{Math.round(endSec - startSec)} s</span>
    </div>
  );
}

/** "0:45 to 1:15". */
const spoken = ({ startSec, durationSec }: ExactPreview): string =>
  `${formatDuration(startSec)} to ${formatDuration(startSec + durationSec)}`;

/** What the meters read in the exact preview (§4.7.3). */
function readout(preview: ExactPreview): string {
  const { lufsI, shortTermMaxLufs, truePeakDbtp, lra } = preview;
  const parts = [
    lufsI !== null && `${signed(lufsI, 1)} LUFS`,
    shortTermMaxLufs !== null &&
      `loudest 3 s ${signed(shortTermMaxLufs, 1)} LUFS`,
    truePeakDbtp !== null && `peak ${signed(truePeakDbtp, 1)} dBTP`,
    lra !== null && `range ${signed(lra, 1)} LU`,
  ].filter((part) => part !== false);
  return `In those ${String(Math.round(preview.durationSec))} seconds: ${parts.join(", ") || "silence"}`;
}

/** What is heard, and what can be done about it. */
function Exact({ playback }: { playback: MasterPlayback }): React.JSX.Element {
  const { exact, heard, exactIsMarked: here } = playback;
  if (exact.kind === "making") {
    return (
      <>
        <span aria-live="polite">Making the exact preview…</span>
        <ProgressBar label="Exact preview progress" pct={exact.pct} />
        <button type="button" onClick={playback.cancelExact}>
          Cancel
        </button>
      </>
    );
  }
  const ready = exact.kind === "ready";
  const of = ready ? spoken(exact.preview) : "";
  const text =
    heard === "exact"
      ? here
        ? "You hear the exact preview: these 30 seconds are the finished file."
        : `You still hear the exact preview of ${of}, not the marked part.`
      : ready
        ? here
          ? "The exact preview is ready."
          : `The exact preview of ${of} is ready.`
        : exact.kind === "old"
          ? "The song has changed since the exact preview, so you hear the quick one."
          : "You hear a quick preview. The marked 30 seconds can be made exactly like the final file.";
  return (
    <>
      <div className="exact-text">
        <span aria-live="polite">{text}</span>
        {ready && <small>{readout(exact.preview)}</small>}
      </div>
      {ready && heard !== "exact" && (
        <button type="button" onClick={playback.playExact}>
          Play exact preview
        </button>
      )}
      {!(ready && here) && (
        <button type="button" {...tip("exact")} onClick={playback.makeExact}>
          {WORDS.exactPreview}
        </button>
      )}
    </>
  );
}

export default function Listen({
  projectId,
  playback,
  waveform,
}: {
  projectId: string;
  playback: MasterPlayback;
  /** The song as it was imported: the map to find one's way by. */
  waveform: TrackFile | null;
}): React.JSX.Element {
  const { transport, compare, exactError, loudness } = playback;
  const name = useId();
  const side = (to: Compare, label: string): React.JSX.Element => {
    const about = tip(to === "mix" ? "your-mix" : "mastered");
    return (
      <label data-tip={about["data-tip"]}>
        <input
          aria-describedby={about["aria-describedby"]}
          type="radio"
          name={name}
          checked={compare === to}
          onChange={() => {
            playback.setCompare(to);
          }}
        />
        {label}
      </label>
    );
  };
  return (
    <section aria-label="Listen" className="fit listen">
      <div className="listen-row">
        <div className="transport">
          <PlayAndStop playback={playback} onToggle={playback.toggle} />
          {playback.loading && (
            <span role="status" className="loading-audio">
              Loading audio…
            </span>
          )}
          <Position transport={transport} />
        </div>
        <span role="radiogroup" aria-label="Compare" className="segmented">
          {side("mix", "Your mix")}
          {side("mastered", "Mastered")}
        </span>
        <span className="loudness">
          {loudness === "same"
            ? "Same loudness, so it's a fair comparison"
            : "About the same loudness"}
        </span>
      </div>
      <div className="song-map">
        {waveform && (
          <Waveform
            track={waveform}
            name="Song"
            transport={transport}
            span={{ offsetSec: 0, lengthSec: fileSeconds(waveform) }}
          />
        )}
        <Marker playback={playback} />
      </div>
      <div className="listen-row exact">
        <Exact playback={playback} />
      </div>
      {exactError && (
        <ErrorNotice
          message={exactError.message}
          action={{ label: "Try again", run: playback.makeExact }}
          report={{ projectId, error: exactError }}
          details={exactError.details}
        />
      )}
      <div className="listen-row">
        <MonitorControl />
        <LevelMeter
          id="master"
          name="Output"
          watch={playback.watchLevel}
          readout
        />
        <CorrelationMeter watch={playback.watchLevel} />
      </div>
    </section>
  );
}
