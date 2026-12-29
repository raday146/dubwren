/** The monitor section's controls, badge and correlation meter (SPEC §4.7.6, §5.3). */

import { useEffect, useId, useRef } from "react";

import { dialogOpen } from "../keys";
import type { Playback } from "../usePlayback";
import { MONITOR_MODES, type MonitorMode } from "./monitor";
import { setMonitor, useMonitor } from "./monitorPreference";

const LABEL: Record<MonitorMode, string> = {
  stereo: "Stereo",
  mono: "Mono",
  small: "Phone",
  side: "Side",
};
/** What the badge says, so that nobody mixes in mono by accident. */
const BADGE: Record<MonitorMode, string> = {
  stereo: "",
  mono: "MONITOR: MONO",
  small: "MONITOR: PHONE",
  side: "MONITOR: SIDE-ONLY",
};

/** `⌥1`–`⌥4`. The key's place, not its character: `⌥1` types "¡" on a Mac. */
export function useMonitorKeys(): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.repeat || !event.altKey) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey) return;
      const mode =
        MONITOR_MODES[Number(/^Digit([1-4])$/.exec(event.code)?.[1]) - 1];
      if (!mode || dialogOpen()) return;
      event.preventDefault();
      setMonitor({ mode });
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, []);
}

/** Amber in any mode but Stereo. */
export function MonitorBadge(): React.JSX.Element | null {
  const { mode } = useMonitor();
  if (mode === "stereo") return null;
  return (
    <span role="status" className="monitor-badge">
      {BADGE[mode]}
    </span>
  );
}

export function MonitorControl(): React.JSX.Element {
  const { mode, smallHz, sideBoost } = useMonitor();
  const group = useId();
  return (
    <div role="group" aria-label="Monitor" className="monitor">
      <span aria-hidden="true">Listen in</span>
      <span role="radiogroup" aria-label="Listen in" className="segmented">
        {MONITOR_MODES.map((value, i) => (
          <label key={value} data-tip={`listen-${value}`}>
            <input
              aria-describedby={`tip-listen-${value}`}
              type="radio"
              name={group}
              checked={mode === value}
              aria-keyshortcuts={`Alt+${String(i + 1)}`}
              onChange={() => {
                setMonitor({ mode: value });
              }}
            />
            {LABEL[value]}
          </label>
        ))}
      </span>
      {mode === "small" && (
        <select
          aria-label="Phone high cut"
          value={smallHz}
          onChange={(event) => {
            setMonitor({
              smallHz: event.target.value === "8000" ? 8000 : 4000,
            });
          }}
        >
          <option value={4000}>4 kHz</option>
          <option value={8000}>8 kHz</option>
        </select>
      )}
      {mode === "side" && (
        <label>
          <input
            type="checkbox"
            checked={sideBoost}
            onChange={(event) => {
              setMonitor({ sideBoost: event.target.checked });
            }}
          />
          +6 dB
        </label>
      )}
      <MonitorBadge />
    </div>
  );
}

/** Left/right correlation of the program, −1 to +1 (§4.7.6), read before the monitor section. */
export function CorrelationMeter({
  watch,
}: {
  watch: Playback["watchLevel"];
}): React.JSX.Element {
  const meter = useRef<HTMLSpanElement>(null);
  const fill = useRef<HTMLSpanElement>(null);
  const text = useRef<HTMLOutputElement>(null);
  useEffect(
    () =>
      watch("correlation", (level) => {
        const value = level?.correlation ?? 0;
        const read = level ? value.toFixed(2) : "no reading";
        if (fill.current) {
          // From the middle: right of it is in phase, left of it is out of phase.
          fill.current.style.left = `${String(50 + 50 * Math.min(0, value))}%`;
          fill.current.style.width = `${String(50 * Math.abs(value))}%`;
        }
        meter.current?.setAttribute("aria-valuenow", String(value));
        meter.current?.setAttribute("aria-valuetext", read);
        if (text.current) text.current.textContent = read;
      }),
    [watch],
  );
  return (
    <span className="correlation">
      Corr
      <span
        ref={meter}
        className="level correlation-bar"
        role="meter"
        aria-label="Correlation"
        aria-valuemin={-1}
        aria-valuemax={1}
        aria-valuenow={0}
        aria-valuetext="0.00"
      >
        <span ref={fill} className="correlation-fill" />
      </span>
      <output ref={text} aria-hidden="true">
        0.00
      </output>
    </span>
  );
}
