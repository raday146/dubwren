/** Aux layers (SPEC §4.4.4, §4.4.6): what a new one starts as, where a drop puts it, its tempo. */

import type { Track } from "../../../contracts/src/project";
import { clamp, snapToGrid, UNIT } from "./rules";

/** A layer's default trim (§4.4.4). */
const DEFAULT_TRIM_DB = -28;
/** A loop more than this far from the project's tempo is flagged (§4.4.6). */
const TEMPO_TOLERANCE = 0.01;

/** What `layer_import` returns about the file it added. */
export interface ImportedLayer {
  id: string;
  name: string;
  /** Project-relative, in `layers/`. */
  file: string;
}

export function newLayer(
  { id, name, file }: ImportedLayer,
  offsetSec: number,
): Track {
  return {
    id,
    kind: "aux",
    name,
    file,
    variant: "raw",
    color: "stem.aux",
    trimDb: DEFAULT_TRIM_DB,
    faderDb: 0,
    pan: 0,
    hpf: { enabled: false, freqHz: 20 },
    lpf: { enabled: false, freqHz: 20_000 },
    mute: false,
    solo: false,
    offsetSec,
    loop: { enabled: false },
  };
}

/** The tempo a file name states, as in `break_90bpm` or `Amen 172 BPM`; `null` when it has none. */
export function filenameBpm(name: string): number | null {
  const number = "(\\d{2,3}(?:\\.\\d+)?)";
  const found =
    new RegExp(`${number}\\s*[-_ ]?bpm`, "i").exec(name) ??
    new RegExp(`bpm[-_ ]?${number}`, "i").exec(name);
  return found?.[1] ? Number(found[1]) : null;
}

/** The layer's tempo and its ratio to the project's, when they differ by more than 1 %. */
export function tempoMismatch(
  name: string,
  projectBpm: number | null,
): { layerBpm: number; ratio: number } | null {
  const layerBpm = filenameBpm(name);
  if (layerBpm === null || projectBpm === null) return null;
  const ratio = layerBpm / projectBpm;
  return Math.abs(ratio - 1) > TEMPO_TOLERANCE ? { layerBpm, ratio } : null;
}

/**
 * The timeline position of a drop at screen `x`, over the audio columns `box`; snapped to the
 * beat grid when `snap` (the project's tempo) is given.
 */
export function dropOffset(
  x: number,
  box: { left: number; width: number },
  durationSec: number,
  snap: { value: number | null; firstBeatSec: number } | null,
): number {
  const at = clamp((x - box.left) / box.width, UNIT);
  const sec = at * durationSec;
  return snap ? Math.min(durationSec, snapToGrid(sec, snap)) : sec;
}
