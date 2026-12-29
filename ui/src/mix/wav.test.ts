/** Reading a float32 WAV into an AudioBuffer a range at a time, as the asset protocol serves it. */
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadWav } from "./wav";

afterEach(() => {
  vi.unstubAllGlobals();
});

function chunk(id: string, body: number[]): number[] {
  const size = new Uint8Array(new Uint32Array([body.length]).buffer);
  return [...new TextEncoder().encode(id), ...size, ...body];
}

const u16 = (...v: number[]): number[] => v.flatMap((n) => [n & 255, n >> 8]);
const u32 = (n: number): number[] => [
  ...new Uint8Array(new Uint32Array([n]).buffer),
];

/** Left counts 0, 1, 2…; right counts down. */
function wav(frames: number, fmt: number[], extra: number[] = []): Uint8Array {
  const data = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) data.set([i, -i], i * 2);
  const body = [
    ...new TextEncoder().encode("WAVE"),
    ...chunk("fmt ", fmt),
    ...extra,
    ...chunk("data", [...new Uint8Array(data.buffer)]),
  ];
  return new Uint8Array(chunk("RIFF", body));
}

const COMMON = [...u32(44_100), ...u32(352_800), ...u16(8, 32)];
/** ffmpeg's: 18 bytes, then a `fact` chunk, so the data starts at an odd word (byte 58). */
const FLOAT = [...u16(3, 2), ...COMMON, ...u16(0)];
const FACT = chunk("fact", u32(1));
const EXTENSIBLE = [
  ...u16(0xfffe, 2),
  ...COMMON,
  ...u16(22, 32),
  ...u32(3),
  ...u16(3),
  ...new Array<number>(14).fill(0),
];

/** Serves `file` as Tauri does: at most `cap` bytes of the asked range, with a 206. */
function serve(file: Uint8Array, cap = Infinity): string[] {
  const asked: string[] = [];
  vi.stubGlobal(
    "fetch",
    (_url: string, init: { headers: { Range: string } }) => {
      asked.push(init.headers.Range);
      const [, from, to] = /bytes=(\d+)-(\d+)/.exec(init.headers.Range) ?? [];
      const end = Math.min(Number(to) + 1, Number(from) + cap, file.length);
      const body = file.slice(Number(from), end);
      return Promise.resolve({
        ok: true,
        status: 206,
        arrayBuffer: () => Promise.resolve(body.buffer),
      });
    },
  );
  return asked;
}

function allocate(channels: number, frames: number, rate: number) {
  const data = Array.from({ length: channels }, () => new Float32Array(frames));
  return {
    rate,
    length: frames,
    getChannelData: (c: number) => data[c],
  } as unknown as AudioBuffer;
}

async function read(frames: number): Promise<void> {
  const buffer = await loadWav("asset:///a.wav", allocate);
  const count = Array.from({ length: frames }, (_, i) => i);
  expect(buffer?.length).toBe(frames);
  expect(Array.from(buffer?.getChannelData(0) ?? [])).toEqual(count);
  expect(Array.from(buffer?.getChannelData(1) ?? [])).toEqual(
    count.map((i) => (i ? -i : -0)),
  );
}

describe("loadWav", () => {
  it.each([
    ["ffmpeg's float header", FLOAT, FACT],
    ["an extensible header", EXTENSIBLE, []],
  ])("reads %s", async (_name, fmt, extra) => {
    serve(wav(100, fmt, extra));
    await read(100);
  });

  it("asks for the file a range at a time, whatever the server's cap", async () => {
    // 1001 bytes is no whole number of frames: the next range starts after the last whole one.
    const asked = serve(wav(1000, FLOAT, FACT), 1001);
    await read(1000);
    expect(asked.length).toBeGreaterThan(7);
  });

  it("copes with a server that sends the whole file whatever is asked", async () => {
    const file = wav(100, FLOAT);
    vi.stubGlobal("fetch", () =>
      Promise.resolve({
        ok: true,
        status: 200,
        arrayBuffer: () => Promise.resolve(file.slice().buffer),
      }),
    );
    await read(100);
  });

  it("reads nothing past the header when there is no room for the audio", async () => {
    const asked = serve(wav(1000, FLOAT), 100);
    expect(await loadWav("asset:///a.wav", () => null)).toBeNull();
    expect(asked).toHaveLength(1);
  });

  it.each([
    ["16-bit PCM", wav(4, [...u16(1, 2), ...COMMON.slice(0, -2), ...u16(16)])],
    ["a file that is no WAV", new Uint8Array(64)],
    ["a truncated file", wav(1000, FLOAT).slice(0, 200)],
  ])("refuses %s", async (_name, file) => {
    serve(file);
    await expect(loadWav("asset:///a.wav", allocate)).rejects.toThrow(/WAV/);
  });

  it("refuses a failed request", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve({ ok: false, status: 404 }));
    await expect(loadWav("asset:///a.wav", allocate)).rejects.toThrow(/404/);
  });
});
