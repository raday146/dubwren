/**
 * The mixer's rules, free of React and Web Audio: the spec's value ranges (the ones in
 * contracts/src/project.ts), Solo and Mute (§4.4.3), the beat grid and A/B level matching.
 */

import type { Track } from "../../../contracts/src/project";
import type { PrepTrack } from "../prep/types";

export const RANGES = {
  trimDb: { min: -60, max: 12 },
  /** The fader's bottom is −∞; the schema bounds only the top. */
  faderDb: { min: -60, max: 6 },
  pan: { min: -1, max: 1 },
  hpfHz: { min: 20, max: 2000 },
  lpfHz: { min: 200, max: 20_000 },
} as const;

/** The project's sample rate (§4.4.3): the conformed files are at it and so is the context. */
export const SAMPLE_RATE = 44_100;

/** Beats in a bar: the tempo is counted in 4/4. */
export const BEATS_PER_BAR = 4;

/** `value` held between `min` and `max`. */
export function clamp(
  value: number,
  { min, max }: { min: number; max: number },
): number {
  return Math.min(max, Math.max(min, value));
}

/** `0..1`, for positions along a row. */
export const UNIT = { min: 0, max: 1 } as const;

/** How long a conformed file plays. */
export function fileSeconds(file: {
  frames: number;
  sampleRate: number;
}): number {
  return file.frames / file.sampleRate;
}

/** A track the schema accepts: `project_save` refuses anything else, and saving stops. */
export function clampTrack(track: Track): Track {
  const { faderDb } = track;
  return {
    ...track,
    trimDb: clamp(track.trimDb, RANGES.trimDb),
    faderDb:
      faderDb === null || faderDb === -Infinity
        ? null
        : Math.min(RANGES.faderDb.max, faderDb),
    pan: clamp(track.pan, RANGES.pan),
    hpf: { ...track.hpf, freqHz: clamp(track.hpf.freqHz, RANGES.hpfHz) },
    lpf: { ...track.lpf, freqHz: clamp(track.lpf.freqHz, RANGES.lpfHz) },
  };
}

/**
 * A click on Solo: exclusive, or with `additive` (⌘) added to or removed from the solo set. A
 * stem is never soloed and muted at once.
 */
export function soloClicked(
  tracks: Track[],
  id: string,
  additive: boolean,
): Track[] {
  const target = tracks.find((t) => t.id === id);
  const soloed = tracks.filter((t) => t.solo).length;
  const on = additive ? !target?.solo : !(target?.solo && soloed === 1);
  return tracks.map((t) => {
    if (t.id === id) return { ...t, solo: on, mute: on ? false : t.mute };
    return additive || !t.solo ? t : { ...t, solo: false };
  });
}

export function muteClicked(tracks: Track[], id: string): Track[] {
  return tracks.map((t) => {
    if (t.id !== id) return t;
    return { ...t, mute: t.solo || !t.mute, solo: false };
  });
}

/**
 * The one snap rule (§4.4.4): the grid line nearest to `sec`, every `beats` beats from the
 * first-beat marker. Without a tempo there is no grid.
 */
export function snapToGrid(
  sec: number,
  bpm: { value: number | null; firstBeatSec: number },
  /** `BEATS_PER_BAR` snaps to bars. */
  beats = 1,
): number {
  if (!bpm.value) return sec;
  const step = (60 / bpm.value) * beats;
  const at =
    bpm.firstBeatSec + Math.round((sec - bpm.firstBeatSec) / step) * step;
  return at < 0 ? at + step : at;
}

/** The first-beat marker, moved by `ms` milliseconds inside the song. */
export function nudgeFirstBeat(
  sec: number,
  ms: number,
  durationSec: number,
): number {
  const moved = Math.round((sec + ms / 1000) * 1e6) / 1e6;
  return clamp(moved, { min: 0, max: durationSec });
}

/**
 * The linear gain that plays `variant` as loud as the quieter of the two files (§4.8.8, the
 * `⌥` A/B). Only ever turns down, so it cannot clip.
 */
export function matchGain(
  lufs: PrepTrack["lufsI"],
  variant: Track["variant"],
): number {
  if (lufs.raw === null || lufs.prepped === null) return 1;
  return (
    10 ** ((Math.min(lufs.raw, lufs.prepped) - (lufs[variant] as number)) / 20)
  );
}
