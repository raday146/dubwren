/**
 * A strip value (SPEC §5.5): drag it, finer with `⇧`; double-click for its default; arrow keys
 * step it; click the number to type one.
 */

import { useRef, useState } from "react";

import { clamp, UNIT } from "./rules";

/** Pixels of drag from one end of the range to the other. */
const TRAVEL_PX = 150;
const FINE = 0.1;

export interface Scale {
  min: number;
  max: number;
  /** The default, which a double click restores; `null` where the default is no value at all. */
  reset: number | null;
  /** One arrow press; with `⇧`, one unit of the last decimal. A log scale steps by 5 %. */
  step: number;
  decimals: number;
  log?: boolean;
  /** The bottom of the range is `null`: a fader's −∞. */
  floorIsNull?: boolean;
  format: (value: number | null) => string;
  /** `undefined` for text that is no value. */
  parse: (text: string) => number | null | undefined;
}

/** Each drag is one undo step; this keeps them apart. */
let drags = 0;

export default function Control({
  label,
  scale,
  value,
  vertical = false,
  disabled = false,
  describedBy,
  onChange,
}: {
  label: string;
  scale: Scale;
  value: number | null;
  vertical?: boolean;
  /** Shows its value, but cannot be moved; `describedBy` says why. */
  disabled?: boolean;
  /** The id of what says more about it. */
  describedBy?: string;
  onChange: (value: number | null, gesture?: string) => void;
}): React.JSX.Element {
  const { min, max, log, decimals } = scale;
  const drag = useRef<{
    x: number;
    y: number;
    at: number;
    value: number | null;
    gesture: string;
  } | null>(null);
  const [typed, setTyped] = useState<string | null>(null);

  const positionOf = (v: number | null): number => {
    if (v === null) return 0;
    return clamp(
      log ? Math.log(v / min) / Math.log(max / min) : (v - min) / (max - min),
      UNIT,
    );
  };
  const round = (v: number): number => {
    const unit = 10 ** decimals;
    return Math.round(v * unit) / unit;
  };
  const valueAt = (position: number): number | null => {
    if (position <= 0 && scale.floorIsNull) return null;
    return round(
      log
        ? min * (max / min) ** position
        : min + (max - min) * clamp(position, UNIT),
    );
  };
  const stepped = (steps: number, fine: boolean): number => {
    const from = value ?? min;
    const unit = 10 ** -decimals;
    const step = log
      ? Math.max(unit, from * (fine ? 0.005 : 0.05))
      : fine
        ? unit
        : scale.step;
    return round(clamp(from + steps * step, { min, max }));
  };

  const commit = (): void => {
    if (typed === null) return;
    const next = scale.parse(typed.trim());
    setTyped(null);
    if (next !== undefined) onChange(next);
  };

  return (
    <span
      className="control"
      data-vertical={vertical || undefined}
      data-disabled={disabled || undefined}
    >
      <span
        role="slider"
        tabIndex={0}
        aria-label={label}
        aria-disabled={disabled || undefined}
        aria-describedby={describedBy}
        aria-orientation={vertical ? "vertical" : "horizontal"}
        aria-valuemin={min}
        aria-valuemax={max}
        aria-valuenow={value ?? min}
        aria-valuetext={scale.format(value)}
        style={{ "--at": positionOf(value) } as React.CSSProperties}
        onPointerDown={(event) => {
          if (event.button !== 0 || disabled) return;
          event.preventDefault();
          event.currentTarget.focus({ preventScroll: true });
          event.currentTarget.setPointerCapture?.(event.pointerId);
          drag.current = {
            x: event.clientX,
            y: event.clientY,
            at: positionOf(value),
            value,
            gesture: `${label}:${String(++drags)}`,
          };
        }}
        onPointerMove={(event) => {
          const held = drag.current;
          if (!held) return;
          const moved = vertical
            ? held.y - event.clientY
            : event.clientX - held.x;
          const at = clamp(
            held.at + (moved / TRAVEL_PX) * (event.shiftKey ? FINE : 1),
            UNIT,
          );
          const next = valueAt(at);
          drag.current = {
            ...held,
            x: event.clientX,
            y: event.clientY,
            at,
            value: next,
          };
          if (next !== held.value) onChange(next, held.gesture);
        }}
        onPointerUp={() => {
          drag.current = null;
        }}
        onPointerCancel={() => {
          drag.current = null;
        }}
        onDoubleClick={() => {
          if (!disabled) onChange(scale.reset);
        }}
        onKeyDown={(event) => {
          const steps: Record<string, number> = {
            ArrowUp: 1,
            ArrowRight: 1,
            ArrowDown: -1,
            ArrowLeft: -1,
            PageUp: 10,
            PageDown: -10,
          };
          if (disabled || event.metaKey || event.ctrlKey || event.altKey)
            return;
          const by = steps[event.key];
          if (by !== undefined) onChange(stepped(by, event.shiftKey));
          else if (event.key === "Home") onChange(valueAt(0));
          else if (event.key === "End") onChange(max);
          else return;
          event.preventDefault();
        }}
      />
      {typed === null ? (
        <button
          type="button"
          className="value num"
          aria-label={`Type ${label}, ${scale.format(value)}`}
          disabled={disabled}
          aria-describedby={disabled ? describedBy : undefined}
          onClick={() => {
            setTyped(scale.format(value));
          }}
        >
          {scale.format(value)}
        </button>
      ) : (
        <input
          className="value num"
          aria-label={label}
          autoFocus
          value={typed}
          onFocus={(event) => {
            event.currentTarget.select();
          }}
          onChange={(event) => {
            setTyped(event.target.value);
          }}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") commit();
            else if (event.key === "Escape") setTyped(null);
            else return;
            event.preventDefault();
            event.stopPropagation();
          }}
        />
      )}
    </span>
  );
}
