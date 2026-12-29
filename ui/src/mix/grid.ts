/** The timeline's interval grid (SPEC §4.4.7): where its hairlines and ruler labels go. */

import type { ProjectDocument } from "../../../contracts/src/project";
import { BEATS_PER_BAR } from "./rules";

export type Grid = ProjectDocument["view"]["grid"];

export interface GridLine {
  sec: number;
  /** Shown in the ruler: a bar number, or mm:ss. Empty where a bar has no number. */
  label: string;
}

function mmss(sec: number): string {
  return `${String(Math.floor(sec / 60))}:${String(sec % 60).padStart(2, "0")}`;
}

/**
 * The lines of `grid` over a song `durationSec` long. `bars` counts from the first-beat marker
 * (the bar it starts is bar 1; the lines before it have no number), `time` from 0:00.
 */
export function gridLines(
  grid: Grid,
  bpm: { value: number | null; firstBeatSec: number },
  durationSec: number,
): GridLine[] {
  if (grid.mode === "off" || !(durationSec > 0)) return [];
  if (grid.mode === "time") {
    const lines: GridLine[] = [];
    for (let sec = 0; sec <= durationSec; sec += grid.seconds) {
      lines.push({ sec, label: mmss(sec) });
    }
    return lines;
  }
  if (!bpm.value) return [];
  const every = (60 / bpm.value) * BEATS_PER_BAR * grid.bars;
  const first = Math.ceil(-bpm.firstBeatSec / every - 1e-9);
  const last = Math.floor((durationSec - bpm.firstBeatSec) / every + 1e-9);
  const lines: GridLine[] = [];
  for (let k = first; k <= last; k++) {
    const bar = k * grid.bars + 1;
    lines.push({
      sec: bpm.firstBeatSec + k * every,
      label: bar >= 1 ? String(bar) : "",
    });
  }
  return lines;
}
