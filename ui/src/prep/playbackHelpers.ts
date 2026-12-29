/** Shared by the tests that play stem rows against `fakeAudio`. */
import { act, fireEvent, screen } from "@testing-library/react";
import { vi } from "vitest";

import { contexts, FakeContext } from "./fakeAudio";
import type { PrepTrack, TrackFile } from "./types";

export function file(name: string): TrackFile {
  return {
    name,
    wav: `/p/${name}.wav`,
    channels: 2,
    frames: 441_000,
    sampleRate: 44_100,
    peaks: [],
  };
}

export function row(id: string, muted = false): PrepTrack {
  return {
    id,
    name: id,
    role: "main",
    label: null,
    muted,
    variant: "prepped",
    raw: file(id),
    prepped: file(`${id}.prepped`),
    lufsI: { raw: null, prepped: null },
  };
}

/** Four frames of float32 stereo, as a WAV file. */
export function wav(): ArrayBuffer {
  const bytes = new Uint8Array(44 + 32);
  const view = new DataView(bytes.buffer);
  bytes.set(new TextEncoder().encode("RIFF"), 0);
  bytes.set(new TextEncoder().encode("WAVEfmt "), 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 3, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, 44_100, true);
  view.setUint16(34, 32, true);
  bytes.set(new TextEncoder().encode("data"), 36);
  view.setUint32(40, 32, true);
  return bytes.buffer;
}

/** Fake Web Audio and a `fetch` of the stems; `vi.unstubAllGlobals` takes both away. */
export function stubAudio(): void {
  contexts.length = 0;
  vi.stubGlobal("AudioContext", FakeContext);
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve({
        ok: true,
        status: 206,
        arrayBuffer: () => Promise.resolve(wav()),
      }),
    ),
  );
}

/** Clicks a button; a leading `⌘` in `name` holds ⌘ down. */
export async function press(name: string): Promise<void> {
  const metaKey = name.startsWith("⌘");
  const label = metaKey ? name.slice(1) : name;
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: label }), { metaKey });
  });
}

export function context(): FakeContext {
  const ctx = contexts[0];
  if (!ctx) throw new Error("nothing was played");
  return ctx;
}

/** Where each gate is, or is heading. */
export function gates(): number[] {
  return context().gains.map(
    (g) =>
      (g.gain.setTargetAtTime.mock.lastCall?.[0] as number | undefined) ??
      g.gain.value,
  );
}
