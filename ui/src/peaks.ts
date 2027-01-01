/** Reading the engine's peak files (SPEC §4.4.5): enough to draw, never the audio itself. */

/** The coarsest level that is not coarser than one screen pixel; the finest if none is fine enough. */
export function pickLevel(
  frames: number,
  widthPx: number,
  levels: number[],
): number {
  const wanted = frames / widthPx;
  const sorted = [...levels].sort((a, b) => a - b);
  const fine = sorted.filter((spp) => spp <= wanted);
  return fine.at(-1) ?? sorted[0] ?? 256;
}

/**
 * A peak file is, per channel in order, little-endian Float32 `[min, max]` pairs.
 * Returns one flat `[min, max, min, max, ...]` array per channel.
 */
export function parsePeaks(
  buffer: ArrayBuffer,
  channels: number,
): Float32Array[] {
  const view = new DataView(buffer);
  const floats = Math.floor(view.byteLength / 4);
  const perChannel = Math.floor(floats / channels);
  return Array.from({ length: channels }, (_, c) => {
    const out = new Float32Array(perChannel);
    for (let i = 0; i < perChannel; i++) {
      out[i] = view.getFloat32((c * perChannel + i) * 4, true);
    }
    return out;
  });
}

/** Merges a channel's pairs into exactly one `[min, max]` per screen column. */
export function columnsFor(pairs: Float32Array, columns: number): Float32Array {
  const pixels = pairs.length / 2;
  const out = new Float32Array(columns * 2);
  for (let x = 0; x < columns; x++) {
    const start = Math.floor((x * pixels) / columns);
    const end = Math.max(start + 1, Math.floor(((x + 1) * pixels) / columns));
    let min = Infinity;
    let max = -Infinity;
    for (let p = start; p < Math.min(end, pixels); p++) {
      min = Math.min(min, pairs[p * 2] ?? 0);
      max = Math.max(max, pairs[p * 2 + 1] ?? 0);
    }
    out[x * 2] = Number.isFinite(min) ? min : 0;
    out[x * 2 + 1] = Number.isFinite(max) ? max : 0;
  }
  return out;
}

/**
 * `count` of a channel's pairs as a loop plays them: round and round the `period` pairs from
 * `start` on, `from` pairs into it at first. Only `count` is a whole number.
 */
export function tilePeaks(
  pairs: Float32Array,
  count: number,
  { from, start, period }: { from: number; start: number; period: number },
): Float32Array {
  const out = new Float32Array(count * 2);
  for (let i = 0; i < count; i++) {
    const at = Math.floor(start + ((from + i) % period)) * 2;
    out[i * 2] = pairs[at] ?? 0;
    out[i * 2 + 1] = pairs[at + 1] ?? 0;
  }
  return out;
}
