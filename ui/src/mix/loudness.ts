/** The loudness lane's data (SPEC §4.4.7): the engine's short-term curve, and what is read off it. */

/** `analyze.loudnessCurve`'s file: value i is the 3 s starting at i × `hopMs`; silence is −∞. */
export interface Curve {
  values: Float32Array;
  hopMs: number;
  windowMs: number;
}

export function parseLoudness(buffer: ArrayBuffer): Float32Array {
  const view = new DataView(buffer);
  const out = new Float32Array(Math.floor(view.byteLength / 4));
  for (let i = 0; i < out.length; i++) out[i] = view.getFloat32(i * 4, true);
  return out;
}

/**
 * The average short-term loudness of `[startSec, endSec)`: of the windows centred inside it,
 * their mean energy. `null` where the curve has none (it stops 3 s before the end).
 */
export function averageLufs(
  { values, hopMs, windowMs }: Curve,
  startSec: number,
  endSec: number,
): number | null {
  const centre = (i: number): number => (i * hopMs + windowMs / 2) / 1000;
  let energy = 0;
  let count = 0;
  for (let i = 0; i < values.length; i++) {
    const at = centre(i);
    if (at < startSec) continue;
    if (at >= endSec) break;
    energy += 10 ** ((values[i] as number) / 10);
    count++;
  }
  if (count === 0) return null;
  return energy === 0 ? -Infinity : 10 * Math.log10(energy / count);
}

export function formatLufs(lufs: number | null): string {
  if (lufs === null) return "–";
  return lufs === -Infinity
    ? "−∞ LUFS"
    : `${lufs.toFixed(1).replace("-", "−")} LUFS`;
}

/** The lane shows this many LU under the loudest value. */
const LANE_SPAN_LU = 24;

/** The LUFS at the lane's top and bottom: the loudest value rounded up to 3, and 24 LU below. */
export function laneRange({ values }: Curve): { top: number; bottom: number } {
  let max = -Infinity;
  for (const v of values) if (v > max) max = v;
  const top = Number.isFinite(max) ? Math.ceil(max / 3) * 3 : 0;
  return { top, bottom: top - LANE_SPAN_LU };
}
