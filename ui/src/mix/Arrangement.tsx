/**
 * The arrangement aids of the Mix timeline (SPEC §4.4.7): the interval grid, the section strip
 * and the loudness lane. None of them touches the audio.
 */

import { useEffect, useRef, useState } from "react";

import type { ProjectDocument } from "../../../contracts/src/project";
import type { GridLine, Grid } from "./grid";
import { averageLufs, formatLufs, laneRange, type Curve } from "./loudness";
import { clamp, UNIT } from "./rules";
import type { SectionRange } from "./sections";

type View = ProjectDocument["view"];

const BARS = [1, 2, 4, 8, 16] as const;
const SECONDS = [5, 10, 15, 30] as const;

function gridValue({ mode, bars, seconds }: Grid): string {
  if (mode === "off") return "off";
  return mode === "bars" ? `bars:${String(bars)}` : `time:${String(seconds)}`;
}

/** The interval grid, saved with the project. */
export function GridPicker({
  view,
  onChange,
}: {
  view: View;
  onChange: (view: View) => void;
}): React.JSX.Element {
  const pick = (value: string): void => {
    const [mode, n] = value.split(":");
    const grid = { ...view.grid, mode: mode as Grid["mode"] };
    if (mode === "bars") grid.bars = Number(n) as Grid["bars"];
    if (mode === "time") grid.seconds = Number(n) as Grid["seconds"];
    onChange({ ...view, grid });
  };
  return (
    <label>
      Grid
      <select
        aria-label="Grid"
        value={gridValue(view.grid)}
        onChange={(event) => {
          pick(event.target.value);
        }}
      >
        {BARS.map((n) => (
          <option key={`bars:${String(n)}`} value={`bars:${String(n)}`}>
            {n === 1 ? "1 bar" : `${String(n)} bars`}
          </option>
        ))}
        {SECONDS.map((n) => (
          <option key={`time:${String(n)}`} value={`time:${String(n)}`}>
            {`${String(n)} s`}
          </option>
        ))}
        <option value="off">Off</option>
      </select>
    </label>
  );
}

/** Shows the loudness lane; saved with the project. */
export function LaneSwitch({
  view,
  onChange,
}: {
  view: View;
  onChange: (view: View) => void;
}): React.JSX.Element {
  return (
    <label>
      <input
        type="checkbox"
        checked={view.showLoudnessLane}
        onChange={(event) => {
          onChange({ ...view, showLoudnessLane: event.target.checked });
        }}
      />
      Loudness lane
    </label>
  );
}

/** Hairlines through every row, and their labels in the ruler. Positions are percentages, so
 * they stay on their boundaries at any width. */
export function GridLines({
  lines,
  duration,
}: {
  lines: GridLine[];
  duration: number;
}): React.JSX.Element {
  return (
    <div className="grid-lines" aria-hidden="true">
      {lines.map(({ sec, label }) => (
        <i
          key={sec}
          className="grid-line"
          data-grid-line
          style={{ left: `${String((sec / duration) * 100)}%` }}
        >
          {label && <span>{label}</span>}
        </i>
      ))}
    </div>
  );
}

let drags = 0;

function SectionStart({
  range,
  duration,
  onMove,
  onNudge,
  onRemove,
}: {
  range: SectionRange;
  duration: number;
  /** A drag: Snap applies. */
  onMove: (id: string, sec: number, gesture?: string) => void;
  /** An arrow key: it moves exactly that far, Snap or not. */
  onNudge: (id: string, sec: number, gesture?: string) => void;
  onRemove: (id: string) => void;
}): React.JSX.Element {
  const { section, startSec } = range;
  const drag = useRef<string | null>(null);
  return (
    <div
      role="slider"
      tabIndex={0}
      className="section-start"
      aria-label={`${section.name} start`}
      aria-valuemin={0}
      aria-valuemax={duration}
      aria-valuenow={startSec}
      aria-valuetext={`${startSec.toFixed(3)} s`}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.focus({ preventScroll: true });
        event.currentTarget.setPointerCapture?.(event.pointerId);
        drag.current = `section:${section.id}:${String(++drags)}`;
      }}
      onPointerMove={(event) => {
        const strip = event.currentTarget.closest("[data-section-strip]");
        if (!drag.current || !strip) return;
        const box = strip.getBoundingClientRect();
        const at = ((event.clientX - box.left) / box.width) * duration;
        onMove(section.id, at, drag.current);
      }}
      onPointerUp={() => {
        drag.current = null;
      }}
      onPointerCancel={() => {
        drag.current = null;
      }}
      onKeyDown={(event) => {
        if (event.key === "Delete" || event.key === "Backspace") {
          event.preventDefault();
          onRemove(section.id);
          return;
        }
        const step = { ArrowLeft: -0.1, ArrowRight: 0.1 }[event.key];
        if (!step || event.metaKey || event.ctrlKey || event.altKey) return;
        event.preventDefault();
        onNudge(section.id, startSec + step * (event.shiftKey ? 10 : 1));
      }}
    />
  );
}

function SectionBody({
  range,
  average,
  selected,
  onSelect,
  onRename,
}: {
  range: SectionRange;
  /** Shown once the loudness curve is there. */
  average: number | null | undefined;
  selected: boolean;
  onSelect: (id: string) => void;
  onRename: (id: string, name: string) => void;
}): React.JSX.Element {
  const { section } = range;
  const [editing, setEditing] = useState(false);
  if (editing) {
    const done = (name: string | null): void => {
      setEditing(false);
      if (name !== null) onRename(section.id, name);
    };
    return (
      <input
        className="section-name-input"
        aria-label="Section name"
        defaultValue={section.name}
        autoFocus
        onFocus={(event) => {
          event.currentTarget.select();
        }}
        onBlur={(event) => {
          done(event.currentTarget.value);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") done(event.currentTarget.value);
          if (event.key === "Escape") done(null);
        }}
      />
    );
  }
  return (
    <button
      type="button"
      className="section-body"
      aria-label={`Loop ${section.name}`}
      aria-pressed={selected}
      title="Click to loop this section, double-click to rename"
      onClick={(event) => {
        // The second click of a double-click is the rename's, not another selection.
        if (event.detail <= 1) onSelect(section.id);
      }}
      onDoubleClick={() => {
        setEditing(true);
      }}
    >
      <span className="section-name">{section.name}</span>
      {average !== undefined && (
        <small className="num">{formatLufs(average)}</small>
      )}
    </button>
  );
}

/** The strip above the tracks: a block per section, taken hold of by its start. */
export function SectionStrip({
  ranges,
  duration,
  curve,
  selected,
  onSelect,
  onMove,
  onNudge,
  onRemove,
  onRename,
}: {
  ranges: SectionRange[];
  duration: number;
  curve: Curve | null;
  selected: string | null;
  onSelect: (id: string) => void;
  onMove: (id: string, sec: number, gesture?: string) => void;
  onNudge: (id: string, sec: number, gesture?: string) => void;
  onRemove: (id: string) => void;
  onRename: (id: string, name: string) => void;
}): React.JSX.Element {
  return (
    <div className="timeline-row section-row">
      <div className="row-head">
        <strong>Sections</strong>
        {ranges.length === 0 && <small>⇧M adds one</small>}
      </div>
      <div className="section-strip" data-section-strip>
        {ranges.map((range) => (
          <div
            key={range.section.id}
            className="section"
            data-color={range.section.color}
            data-selected={range.section.id === selected || undefined}
            style={{
              left: `${String((range.startSec / duration) * 100)}%`,
              width: `${String(((range.endSec - range.startSec) / duration) * 100)}%`,
            }}
          >
            <SectionBody
              range={range}
              average={
                curve && averageLufs(curve, range.startSec, range.endSec)
              }
              selected={range.section.id === selected}
              onSelect={onSelect}
              onRename={onRename}
            />
            <SectionStart
              range={range}
              duration={duration}
              onMove={onMove}
              onNudge={onNudge}
              onRemove={onRemove}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

/** Draws the curve across the canvas: a point per window, at the window's centre. */
function drawCurve(
  el: HTMLCanvasElement,
  curve: Curve,
  duration: number,
): void {
  const g = el.getContext("2d", { willReadFrequently: true });
  if (!g) return;
  const scale = window.devicePixelRatio || 1;
  const width = Math.round((el.clientWidth || 800) * scale);
  const height = Math.round((el.clientHeight || 48) * scale);
  // Setting the size also clears the canvas.
  el.width = width;
  el.height = height;
  g.strokeStyle = getComputedStyle(el).color;
  g.lineWidth = scale;
  const { top, bottom } = laneRange(curve);
  g.beginPath();
  curve.values.forEach((lufs, i) => {
    const x =
      ((i * curve.hopMs + curve.windowMs / 2) / 1000 / duration) * width;
    const level = clamp((lufs - bottom) / (top - bottom), UNIT);
    const y = height - level * height;
    if (i === 0) g.moveTo(x, y);
    else g.lineTo(x, y);
  });
  g.stroke();
}

/** The loudness lane: the conformed source's short-term loudness under the tracks. */
export function LoudnessLane({
  curve,
  error,
  duration,
}: {
  curve: Curve | null;
  error: string | null;
  duration: number;
}): React.JSX.Element {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = canvas.current;
    if (!el || !curve) return;
    drawCurve(el, curve, duration);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      drawCurve(el, curve, duration);
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [curve, duration]);
  const range = curve ? laneRange(curve) : null;
  return (
    <div className="timeline-row loudness-row">
      <div className="row-head">
        <strong>Loudness</strong>
        {range && (
          <small className="num">
            {`${String(range.top)} to ${String(range.bottom)} LUFS`.replaceAll(
              "-",
              "−",
            )}
          </small>
        )}
      </div>
      <div className="row-wave">
        {error ? (
          <small role="alert">Could not read the loudness: {error}</small>
        ) : (
          <canvas
            ref={canvas}
            role="img"
            aria-label="Loudness over time, short-term LUFS of the conformed source"
          />
        )}
      </div>
    </div>
  );
}
