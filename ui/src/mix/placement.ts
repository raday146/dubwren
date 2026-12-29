/**
 * Where a layer starts when the transport starts at `t` (SPEC §4.4.4): the start rule, free of
 * Web Audio so that the player and the parity test follow the same one.
 */

import { SAMPLE_RATE } from "./rules";

export interface Placement {
  /** Where on the timeline the file starts. */
  offsetSec: number;
  /** The period of the seam-treated loop file, or `null` when the layer does not loop. */
  loopSec: number | null;
  /** The length of the file that plays. */
  lengthSec: number;
}

export interface Start {
  /** Seconds after the group's `when`. */
  delay: number;
  /** Where in the file to start. */
  offset: number;
  /** Seconds after the group's `when` at which the song ends: a layer is cut there (§4.6). */
  stopAfter: number;
}

/** `null` when the layer has nothing left to play from `t`. */
export function startRule(
  t: number,
  { offsetSec: placed, loopSec, lengthSec }: Placement,
  songSec: number,
): Start | null {
  // A whole sample, as the render places it: Web Audio would start between samples, and an
  // offset plus a nudge (§4.8.14) is rarely a whole number of them.
  const offsetSec = Math.round(placed * SAMPLE_RATE) / SAMPLE_RATE;
  if (t >= songSec || offsetSec >= songSec) return null;
  const stopAfter = songSec - t;
  if (t < offsetSec) return { delay: offsetSec - t, offset: 0, stopAfter };
  const elapsed = t - offsetSec;
  if (loopSec !== null) {
    return { delay: 0, offset: elapsed % loopSec, stopAfter };
  }
  return elapsed < lengthSec ? { delay: 0, offset: elapsed, stopAfter } : null;
}
