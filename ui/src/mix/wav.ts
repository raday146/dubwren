/**
 * A float32 WAV (every stem is one, SPEC §4.3) read straight into an `AudioBuffer`, a range at a
 * time. `fetch` + `decodeAudioData` holds the whole file beside the decoded copy, which puts a
 * 5-minute, 8-track project over the memory limit (Spike S1).
 */

/** Tauri's asset protocol sends at most this much of a range. */
const CHUNK = 1000 * 1024;
const FLOAT = 3;
const EXTENSIBLE = 0xfffe;

export type Allocate = (
  channels: number,
  frames: number,
  sampleRate: number,
) => AudioBuffer | null;

/** The bytes of `url` from `start`: a chunk of them, or whatever the server gives. */
async function range(url: string, start: number): Promise<Uint8Array> {
  const response = await fetch(url, {
    headers: { Range: `bytes=${String(start)}-${String(start + CHUNK - 1)}` },
  });
  if (!response.ok) {
    throw new Error(`Could not read the audio (${String(response.status)}).`);
  }
  const body = await response.arrayBuffer();
  // A 200 is the whole file: take it from where the range was to start.
  return new Uint8Array(body, response.status === 206 ? 0 : start);
}

function header(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const id = (at: number): string =>
    String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.byteLength < 12 || id(0) !== "RIFF" || id(8) !== "WAVE") {
    throw new Error("Not a WAV file.");
  }
  let format: { channels: number; sampleRate: number } | undefined;
  for (let at = 12; at + 8 <= bytes.byteLength;) {
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (id(at) === "data") {
      if (!format?.channels) break;
      return {
        ...format,
        start: body,
        frames: Math.floor(size / (format.channels * 4)),
      };
    }
    if (id(at) === "fmt ") {
      let tag = view.getUint16(body, true);
      if (tag === EXTENSIBLE) tag = view.getUint16(body + 24, true);
      if (tag !== FLOAT || view.getUint16(body + 14, true) !== 32) {
        throw new Error("This WAV is not 32-bit float.");
      }
      format = {
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
      };
    }
    at = body + size + (size % 2);
  }
  throw new Error("This WAV has no readable audio.");
}

/** `null` when `allocate` gave no buffer: there is no room, and nothing more is read. */
export async function loadWav(
  url: string,
  allocate: Allocate,
): Promise<AudioBuffer | null> {
  let bytes = await range(url, 0);
  const { channels, sampleRate, frames, start } = header(bytes);
  const buffer = allocate(channels, frames, sampleRate);
  if (!buffer) return null;
  const outputs = Array.from({ length: channels }, (_, c) =>
    buffer.getChannelData(c),
  );
  const block = channels * 4;
  let chunk = bytes.buffer as ArrayBuffer & { transfer?: (to: 0) => void };
  bytes = bytes.subarray(start);
  for (let done = 0; ;) {
    const count = Math.min(frames - done, Math.floor(bytes.byteLength / block));
    // A `Float32Array` view has to start on a whole word; ffmpeg's data does not.
    const aligned =
      bytes.byteOffset % 4 ? bytes.slice(0, count * block) : bytes;
    const samples = new Float32Array(
      aligned.buffer,
      aligned.byteOffset,
      count * channels,
    );
    outputs.forEach((out, c) => {
      for (let i = 0; i < count; i++) {
        out[done + i] = samples[i * channels + c] as number;
      }
    });
    done += count;
    // Free it now: left to the collector, a song's chunks pile up to the size of its files.
    chunk.transfer?.(0);
    if (done === frames) return buffer;
    bytes = await range(url, start + done * block);
    chunk = bytes.buffer as typeof chunk;
    if (bytes.byteLength < block) throw new Error("This WAV is cut short.");
  }
}
