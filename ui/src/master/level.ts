/** How loud "Your mix" and "Mastered" are to be played (SPEC §4.7.3): as loud as each other. */

import type {
  MasterChain,
  ProjectDocument,
} from "../../../contracts/src/project";
import { autoGainDb } from "./colour";

/** What a mix is taken to be before anything of it was heard or measured. */
const TYPICAL_LUFS = -16;
/** Meters read the mean of two channels, and loudness their sum with a filter: about this much. */
const LUFS_OVER_RMS_DB = 2;
/** Meters send this often; a few seconds are enough to judge by, and older ones count less. */
const POSTS_PER_SEC = 30;
const MEMORY = 1 - 1 / (10 * POSTS_PER_SEC);
/** Pauses and fades say nothing of how loud a song is: under −50 dBFS nothing counts. */
const QUIET = 10 ** (-50 / 20);

const db = (power: number): number => 10 * Math.log10(power);

/** The level of a stretch of music, from what its meter posts. */
export class Listener {
  private power = 0;
  private weight = 0;

  add(rms: number): void {
    if (rms < QUIET) return;
    this.power = this.power * MEMORY + rms * rms;
    this.weight = this.weight * MEMORY + 1;
  }

  clear(): void {
    this.power = this.weight = 0;
  }

  /** In dBFS RMS; `null` before half a second was heard. */
  level(): number | null {
    return this.weight < POSTS_PER_SEC / 2
      ? null
      : db(this.power / this.weight);
  }
}

/**
 * The loudness of the mix: measured, or judged by what was heard of it, but never taken to be
 * quieter than the song's source: a quiet opening would push the preview far too hard.
 */
export function mixLoudness(
  measured: number | null,
  heardDb: number | null,
  sourceLufs: number | null,
): number {
  if (measured !== null) return measured;
  if (heardDb === null) return sourceLufs ?? TYPICAL_LUFS;
  return Math.max(heardDb + LUFS_OVER_RMS_DB, sourceLufs ?? -Infinity);
}

/**
 * The gain before the live preview's limiter: about what the engine finds for the whole song. It
 * is never used for the exact preview, whose gains are measured (§4.7.4).
 */
export function liveGainDb(master: MasterChain, mixLufs: number): number {
  const { inputTrimDb, loudnessTarget, saturation } = master;
  const rms = 10 ** ((mixLufs + inputTrimDb - LUFS_OVER_RMS_DB) / 20);
  const auto = autoGainDb(saturation, rms);
  return loudnessTarget === null
    ? auto
    : auto + loudnessTarget - mixLufs - inputTrimDb;
}

/** The gains that play both as loud as the quieter one; `louderDb` is the master over the mix. */
export function matched(louderDb: number): { mix: number; mastered: number } {
  return { mix: Math.min(0, louderDb), mastered: Math.min(0, -louderDb) };
}

/** With every object's keys in one order: the core gives a document back with its own. */
export function stable(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    typeof inner !== "object" || inner === null || Array.isArray(inner)
      ? inner
      : Object.fromEntries(
          Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : 1)),
        ),
  );
}

/** Everything the finished sound depends on, as the engine's key has it (§4.7.4). */
export function soundOf(
  { tracks, hybridBus }: ProjectDocument,
  master: MasterChain,
): string {
  return stable([
    tracks.map((t) => ({ ...t, name: undefined, color: undefined })),
    hybridBus && { ...hybridBus, touched: undefined, autoMatch: undefined },
    { ...master, presetId: undefined, presetVersion: undefined },
  ]);
}
