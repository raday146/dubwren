/// <reference types="node" />
/**
 * Node side of the parity test: the real engine over its stdio protocol (SPEC §2.4), and the
 * float32 WAV files it reads and writes. The engine runs from `engine/` with `uv`.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import type { ProjectDocument, Track } from "../../contracts/src/project";
import { RATE } from "./fixture";

export interface Call {
  method: string;
  params: Record<string, unknown>;
}

/** Sends every call to one engine process, and returns the results in order. */
export function callEngine(calls: Call[]): Record<string, unknown>[] {
  const input = calls
    .map((c, i) => JSON.stringify({ jsonrpc: "2.0", id: i, ...c }))
    .join("\n");
  const run = spawnSync(
    "uv",
    [
      "run",
      "--frozen",
      "--no-dev",
      "--project",
      "../engine",
      "python",
      "-m",
      "dubwren_engine",
      "--stdio",
    ],
    { input, encoding: "utf8", maxBuffer: 1 << 28, timeout: 240_000 },
  );
  if (run.status !== 0) throw new Error(`The engine failed: ${run.stderr}`);
  const replies = run.stdout
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map(
      (line) =>
        JSON.parse(line) as {
          id: number;
          result?: Record<string, unknown>;
          error?: { message: string };
        },
    );
  return calls.map((c, i) => {
    const reply = replies.find((r) => r.id === i);
    if (!reply?.result) {
      throw new Error(`${c.method}: ${reply?.error?.message ?? "no reply"}`);
    }
    return reply.result;
  });
}

/** A float32 WAV at 44.1 kHz. */
export function writeWav(path: string, channels: Float32Array[]): void {
  const frames = channels[0]?.length ?? 0;
  const bytes = Buffer.alloc(44 + frames * channels.length * 4);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(3, 20);
  bytes.writeUInt16LE(channels.length, 22);
  bytes.writeUInt32LE(RATE, 24);
  bytes.writeUInt32LE(RATE * channels.length * 4, 28);
  bytes.writeUInt16LE(channels.length * 4, 32);
  bytes.writeUInt16LE(32, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(frames * channels.length * 4, 40);
  for (let i = 0; i < frames; i++) {
    channels.forEach((c, ch) => {
      bytes.writeFloatLE(c[i] ?? 0, 44 + (i * channels.length + ch) * 4);
    });
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}

/** The channels of a float32 WAV (this file's writer, or the engine's). */
export function readWav(path: string): number[][] {
  const bytes = readFileSync(path);
  const channels = bytes.readUInt16LE(22);
  let at = 12;
  while (bytes.toString("ascii", at, at + 4) !== "data") {
    at += 8 + bytes.readUInt32LE(at + 4);
  }
  const frames = bytes.readUInt32LE(at + 4) / (channels * 4);
  return Array.from({ length: channels }, (_, ch) =>
    Array.from({ length: frames }, (_, i) =>
      bytes.readFloatLE(at + 8 + (i * channels + ch) * 4),
    ),
  );
}

/** The channels of a 24-bit WAV (`render.master`'s). */
export function readPcm24(path: string): number[][] {
  const bytes = readFileSync(path);
  const frames = bytes.readUInt32LE(40) / 6;
  return [0, 1].map((ch) =>
    Array.from(
      { length: frames },
      (_, i) => bytes.readIntLE(44 + (i * 2 + ch) * 3, 3) / 2 ** 23,
    ),
  );
}

export function track(id: string, patch: Partial<Track> = {}): Track {
  return {
    id,
    kind: "stem",
    name: id,
    file: `stems/${id}.wav`,
    variant: "raw",
    color: "stem.drums",
    trimDb: 0,
    faderDb: 0,
    pan: 0,
    hpf: { enabled: false, freqHz: 20 },
    lpf: { enabled: false, freqHz: 20_000 },
    mute: false,
    solo: false,
    offsetSec: 0,
    loop: { enabled: false },
    ...patch,
  };
}

export function document(
  tracks: Track[],
  durationSec: number,
): ProjectDocument {
  return {
    schemaVersion: 7,
    id: "parity-a1b2c3",
    name: "Parity",
    sampleRate: 44_100,
    bpm: { value: null, source: "estimated", firstBeatSec: 0 },
    source: {
      path: "source/original.wav",
      sha256: "ab",
      durationSec,
      lufsI: null,
    },
    separation: null,
    prep: null,
    hybridBus: null,
    sections: [],
    view: {
      grid: { mode: "bars", bars: 8, seconds: 10 },
      showLoudnessLane: false,
    },
    tracks,
    master: null,
    export: { title: "", artist: "" },
    updatedAt: "2026-12-15T10:00:00.000Z",
  };
}
