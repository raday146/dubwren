/**
 * The Mix screen's timeline (SPEC §5.3): the section strip and the ruler, a row per track, and the
 * grid and the first-beat marker over them all.
 */

import { useRef } from "react";

import { nudgeFirstBeat } from "./rules";

let drags = 0;

function FirstBeat({
  sec,
  duration,
  onMove,
}: {
  sec: number;
  duration: number;
  onMove: (sec: number, gesture?: string) => void;
}): React.JSX.Element {
  const drag = useRef<string | null>(null);
  return (
    <div
      role="slider"
      tabIndex={0}
      className="first-beat"
      aria-label="First beat"
      aria-valuemin={0}
      aria-valuemax={duration}
      aria-valuenow={sec}
      aria-valuetext={`${sec.toFixed(3)} s`}
      title="First beat: drag, or nudge ±1 ms"
      style={{ left: `${String((sec / duration) * 100)}%` }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.focus({ preventScroll: true });
        event.currentTarget.setPointerCapture?.(event.pointerId);
        drag.current = `first-beat:${String(++drags)}`;
      }}
      onPointerMove={(event) => {
        const row = event.currentTarget.parentElement;
        if (!drag.current || !row) return;
        const box = row.getBoundingClientRect();
        const at = ((event.clientX - box.left) / box.width) * duration;
        onMove(nudgeFirstBeat(at, 0, duration), drag.current);
      }}
      onPointerUp={() => {
        drag.current = null;
      }}
      onPointerCancel={() => {
        drag.current = null;
      }}
      onKeyDown={(event) => {
        const ms = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
        if (!ms || event.metaKey || event.ctrlKey || event.altKey) return;
        event.preventDefault();
        onMove(nudgeFirstBeat(sec, ms, duration));
      }}
    />
  );
}

/** The first beat's place and its 1 ms buttons, for the toolbar. */
export function FirstBeatNudge({
  sec,
  duration,
  onMove,
}: {
  sec: number;
  duration: number;
  onMove: (sec: number) => void;
}): React.JSX.Element {
  const step = (ms: number, label: string, arrow: string) => (
    <button
      type="button"
      aria-label={label}
      onClick={() => {
        onMove(nudgeFirstBeat(sec, ms, duration));
      }}
    >
      {arrow}
    </button>
  );
  return (
    <span role="group" aria-label="First beat" className="first-beat-nudge">
      <span aria-hidden="true">First beat</span>
      {step(-1, "First beat 1 ms earlier", "◂")}
      <span className="num">{sec.toFixed(3)} s</span>
      {step(1, "First beat 1 ms later", "▸")}
    </span>
  );
}

export default function Timeline({
  duration,
  firstBeatSec,
  onFirstBeat,
  audioColumnRef,
  children,
  grid,
  sections,
  lane,
}: {
  duration: number;
  /** The audio column's header cell: where a drop's x is read against. */
  audioColumnRef?: React.Ref<HTMLDivElement>;
  /** The rows. */
  children: React.ReactNode;
  firstBeatSec: number;
  onFirstBeat: (sec: number, gesture?: string) => void;
  /** Hairlines over every row (§4.4.7), under the first-beat marker. */
  grid?: React.ReactNode;
  /** The section strip, above the ruler. */
  sections?: React.ReactNode;
  /** The loudness lane, under the tracks. */
  lane?: React.ReactNode;
}): React.JSX.Element {
  return (
    <section aria-label="Timeline" className="timeline">
      {sections}
      <div className="timeline-row ruler">
        <div />
        <div ref={audioColumnRef} />
      </div>
      {children}
      {lane}
      <div className="timeline-overlay">
        {grid}
        <FirstBeat
          sec={firstBeatSec}
          duration={duration}
          onMove={onFirstBeat}
        />
      </div>
    </section>
  );
}
