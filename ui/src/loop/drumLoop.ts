/**
 * The Drum Loop slot's rules (SPEC §4.8.14), free of React and Web Audio: which state the slot is
 * in, what its badge says, how the nudge steps, and what `Guide | Loop` does to the document.
 */

import type {
  DrumLoop,
  ProjectDocument,
  Track,
} from "../../../contracts/src/project";

/** A confidence below this is `AlignUncertain` (§4.8.14). */
export const CONFIDENT = 0.5;
/** The nudge limit, either way (§4.8.14). */
export const NUDGE_LIMIT_MS = 50;

export type SlotState =
  "empty" | "loading" | "loaded" | "aligning" | "aligned" | "uncertain";

/** What the core is doing for the slot; the other states are read from the document. */
export type Job = "loading" | "aligning" | null;

export type Align = NonNullable<DrumLoop["align"]>;

/** The drum loop's aux track: there is one per project. */
export function findLoop(doc: ProjectDocument | null): Track | null {
  return (
    doc?.tracks.find((t) => t.kind === "aux" && t.drumLoop !== undefined) ??
    null
  );
}

/**
 * `track` with its start at `offsetSec`, as a drag or a typed offset puts it (§4.8.14). For the
 * drum loop that is a new base: the nudge starts again from 0 there, so `offsetSec` stays
 * `align.lagSec + nudgeMs / 1000`.
 */
export function moveLoop(track: Track, offsetSec: number): Track {
  const { drumLoop } = track;
  if (!drumLoop) return { ...track, offsetSec };
  const { confidence, alternatives } = drumLoop.align ?? {
    confidence: 0,
    alternatives: [],
  };
  return {
    ...track,
    offsetSec,
    drumLoop: {
      ...drumLoop,
      align: { lagSec: offsetSec, confidence, method: "manual", alternatives },
      nudgeMs: 0,
    },
  };
}

const same = (a: number, b: number): boolean => Math.abs(a - b) < 1e-9;

/** A lag the user picked from the top-3 is the one the loop sits at (`drum_loop_align`). */
function picked({ lagSec, alternatives }: Align): boolean {
  return alternatives.some((lag) => same(lag, lagSec));
}

/** Where the loop sits, to compare with later: another value once it has been moved. */
export function placementOf({ id, offsetSec, drumLoop }: Track): string {
  return JSON.stringify([
    id,
    offsetSec,
    drumLoop?.nudgeMs,
    drumLoop?.align?.lagSec,
  ]);
}

export function slotState(
  track: Track | null,
  job: Job,
  {
    touched = [],
    uncertainAt = null,
  }: {
    /** The bus's list of the user's own values (§4.8.13). */
    touched?: string[];
    /** The placement that the last "Auto-align" was not sure of (`placementOf`). */
    uncertainAt?: string | null;
  } = {},
): SlotState {
  if (job === "loading") return "loading";
  if (!track?.drumLoop) return "empty";
  if (job === "aligning") return "aligning";
  const { align } = track.drumLoop;
  if (!align) return "loaded";
  if (align.confidence >= CONFIDENT) return "aligned";
  // The user asked again since placing the loop, and the answer was unsure.
  if (uncertainAt === placementOf(track)) return "uncertain";
  // The user's own placement (a nudge, a drag, a pick) stands; else the run waits for a pick.
  const own = ["offsetSec", "drumLoop/nudgeMs"].some((path) =>
    touched.includes(`/tracks/${track.id}/${path}`),
  );
  return own || align.method === "manual" || picked(align)
    ? "aligned"
    : "uncertain";
}

/** "Locked · NN%" for an alignment, or how the user placed the loop. */
export function alignBadge(align: Align | null): string | null {
  if (!align) return null;
  if (align.method === "manual") return "Set by hand";
  // A run applies the first of the lags it found, and only when it is sure of it.
  const byRun = same(align.lagSec, align.alternatives[0] ?? align.lagSec);
  return align.confidence >= CONFIDENT && byRun
    ? `Locked · ${String(Math.round(align.confidence * 100))}%`
    : "Picked";
}

export function clampNudge(ms: number): number {
  return Math.max(-NUDGE_LIMIT_MS, Math.min(NUDGE_LIMIT_MS, Math.round(ms)));
}

/** 1 ms a step, 10 ms with Shift (§4.8.14). */
export function nudgeStep(direction: 1 | -1, shift: boolean): number {
  return direction * (shift ? 10 : 1);
}

export type Side = "guide" | "loop";

/** Which of the two is heard; `null` when both or neither are, so the control claims nothing. */
export function abValue(guideMuted: boolean, loopMuted: boolean): Side | null {
  if (guideMuted === loopMuted) return null;
  return loopMuted ? "guide" : "loop";
}

/**
 * `Guide | Loop` is a listening switch, not a document edit (SPEC §4.8.14): the tracks as the mix
 * graph's gates should hear them, one muted and the other not. The document's own `mute` flags,
 * and so the render, stay as the user set them.
 */
export function listenTo<T extends { id: string; mute: boolean }>(
  tracks: T[],
  guideId: string,
  loopId: string,
  side: Side,
): T[] {
  return tracks.map((t) => {
    if (t.id === guideId) return { ...t, mute: side === "loop" };
    if (t.id === loopId) return { ...t, mute: side === "guide" };
    return t;
  });
}

/** Whether a loop's own tempo is within 1 % of the song's (§4.8.11 step 2); so is an unknown one. */
export function loopFits(
  loopBpm: number | undefined,
  bpm: number | null,
): boolean {
  return !loopBpm || bpm === null || Math.abs(loopBpm / bpm - 1) <= 0.01;
}

/**
 * The tempo a loop may have for a song at `bpm`: 1 % off at most (§4.8.11 step 2), rounded inwards
 * so that both ends are taken.
 */
export function loopRange(bpm: number): { from: number; to: number } {
  // Six decimals first: 100 × 0.99 may come out a hair above 99.
  const tenths = (n: number): number => Number((n * 10).toFixed(6));
  return {
    from: Math.ceil(tenths(bpm * 0.99)) / 10,
    to: Math.floor(tenths(bpm * 1.01)) / 10,
  };
}
