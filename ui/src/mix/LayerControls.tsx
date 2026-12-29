/**
 * What "Adjust" opens for an added sound, and with the drum loop's own controls (SPEC §5.3): the
 * layer's offset and loop, and what is wrong with them. Trim, filters and pan are on its strip.
 */

import { useState } from "react";

import type { Track } from "../../../contracts/src/project";
import { tempoMismatch } from "./layers";
import { clamp } from "./rules";

/** A seconds value typed in: it takes effect on Enter or on leaving the field. */
function SecondsField({
  label,
  value,
  onCommit,
}: {
  label: string;
  value: number;
  onCommit: (sec: number) => void;
}): React.JSX.Element {
  const [text, setText] = useState<string | null>(null);
  const commit = (): void => {
    const sec = Number(text);
    if (text !== null && text.trim() !== "" && Number.isFinite(sec)) {
      onCommit(sec);
    }
    setText(null);
  };
  return (
    <input
      className="num seconds"
      type="text"
      inputMode="decimal"
      aria-label={label}
      value={text ?? String(Math.round(value * 1000) / 1000)}
      onChange={(event) => {
        setText(event.target.value);
      }}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") commit();
        if (event.key === "Escape") setText(null);
        // These keys are the player's and the strip's; a field keeps its own.
        event.stopPropagation();
      }}
    />
  );
}

/** Why a layer drifts (§4.4.6), by the tempo in its file's name; `null` when it does not. */
export function tempoWarning(
  fileName: string,
  projectBpm: number | null,
): string | null {
  const mismatch = tempoMismatch(fileName, projectBpm);
  if (!mismatch) return null;
  const { layerBpm, ratio } = mismatch;
  return `${fileName} is ${String(layerBpm)} BPM, the project ${String(projectBpm)} BPM (ratio ${ratio.toFixed(2)}). It plays at its own speed.`;
}

export default function LayerControls({
  settings,
  name,
  lengthSec,
  songSec,
  loopError,
  warning,
  onEdit,
}: {
  settings: Track;
  /** The row's name. */
  name: string;
  /** The file's length; `null` until it is read. */
  lengthSec: number | null;
  songSec: number;
  loopError: string | undefined;
  /** `tempoWarning`'s. */
  warning: string | null;
  onEdit: (id: string, patch: Partial<Track>, gesture?: string) => void;
}): React.JSX.Element {
  const { id, loop } = settings;
  const set = (patch: Partial<Track>): void => {
    onEdit(id, patch);
  };
  return (
    <div className="layer">
      <label>
        Offset
        <SecondsField
          label={`${name} offset (s)`}
          value={settings.offsetSec}
          onCommit={(sec) => {
            set({ offsetSec: clamp(sec, { min: 0, max: songSec }) });
          }}
        />
      </label>
      <label>
        <input
          type="checkbox"
          checked={loop.enabled}
          onChange={(event) => {
            set({ loop: { ...loop, enabled: event.target.checked } });
          }}
        />
        Loop
      </label>
      {loop.enabled && lengthSec !== null && (
        <span className="loop-region">
          Region
          <SecondsField
            label={`${name} loop start (s)`}
            value={loop.startSec ?? 0}
            onCommit={(startSec) => {
              set({
                loop: {
                  ...loop,
                  startSec: clamp(startSec, { min: 0, max: lengthSec }),
                  endSec: loop.endSec ?? lengthSec,
                },
              });
            }}
          />
          –
          <SecondsField
            label={`${name} loop end (s)`}
            value={loop.endSec ?? lengthSec}
            onCommit={(endSec) => {
              set({
                loop: {
                  ...loop,
                  startSec: loop.startSec ?? 0,
                  endSec: clamp(endSec, { min: 0, max: lengthSec }),
                },
              });
            }}
          />
        </span>
      )}
      {loopError && <p role="alert">{loopError}</p>}
      {warning && (
        <p role="status" className="warning">
          {warning}
        </p>
      )}
    </div>
  );
}
