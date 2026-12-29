import { useEffect, useRef } from "react";

import { db, displayLevel, FLOOR_DB } from "../dbScale";
import type { Level } from "../stemPlayer";
import type { Playback } from "../usePlayback";

/** What a screen reader hears; `null` is a meter with nothing to report. */
function valueText(level: Level | null): string {
  if (!level) return "no reading";
  // Nothing below the floor shows on the bars, so no number is given for it either.
  if (displayLevel(level.peak) === 0) return "silent";
  const read = (amplitude: number): string =>
    String(Math.round(Math.max(FLOOR_DB, db(amplitude))));
  return `peak ${read(level.peak)} dB, RMS ${read(level.rms)} dB`;
}

/**
 * A stem's peak and RMS (SPEC §4.4.2), on the waveforms' dB scale. It is written straight to the
 * DOM, so 30 posts a second render nothing.
 */
export default function LevelMeter({
  id,
  name,
  watch,
  readout = false,
}: {
  id: string;
  /** What a screen reader calls the stem. */
  name: string;
  watch: Playback["watchLevel"];
  /** Also writes the reading out beside the bars (the master meter). */
  readout?: boolean;
}): React.JSX.Element {
  const text = useRef<HTMLOutputElement>(null);
  const meter = useRef<HTMLSpanElement>(null);
  const peakBar = useRef<HTMLSpanElement>(null);
  const rmsBar = useRef<HTMLSpanElement>(null);

  useEffect(
    () =>
      watch(id, (level) => {
        const { peak, rms } = level ?? { peak: 0, rms: 0 };
        const reach = (bar: HTMLSpanElement | null, level: number): void => {
          if (bar) bar.style.transform = `scaleX(${String(level)})`;
        };
        reach(peakBar.current, displayLevel(peak));
        reach(rmsBar.current, displayLevel(rms));
        const el = meter.current;
        if (!el) return;
        el.setAttribute(
          "aria-valuenow",
          String(Math.round(FLOOR_DB * (1 - displayLevel(peak)))),
        );
        el.setAttribute("aria-valuetext", valueText(level));
        if (text.current) text.current.textContent = valueText(level);
      }),
    [id, watch],
  );

  const bars = (
    <span
      ref={meter}
      className="level"
      role="meter"
      aria-label={`${name} level`}
      aria-valuemin={FLOOR_DB}
      aria-valuemax={0}
    >
      <span ref={peakBar} className="level-peak" />
      <span ref={rmsBar} className="level-rms" />
    </span>
  );
  if (!readout) return bars;
  return (
    <>
      {bars}
      {/* The meter itself says this to a screen reader. */}
      <output ref={text} aria-hidden="true" />
    </>
  );
}
