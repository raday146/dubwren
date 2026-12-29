/** `StemPlayer`'s own lifetime; what it does on screen is tested through `PrepTracks`. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BufferCache } from "./mix/bufferCache";
import { contexts, FakeBuffer } from "./prep/fakeAudio";
import { stubAudio } from "./prep/playbackHelpers";
import { StemPlayer } from "./stemPlayer";

beforeEach(stubAudio);
afterEach(() => {
  vi.unstubAllGlobals();
});

it("connects nothing of a disposed context to the next one", async () => {
  const player = new StemPlayer(() => undefined);
  const stems = [{ name: "drums", url: "asset:///drums.wav", muted: false }];
  await player.play(stems);
  await player.dispose();
  await player.play(stems);

  const [, next] = contexts;
  expect(next?.gains).toHaveLength(1);
  expect(next?.sources[0]?.connect).toHaveBeenCalledWith(next?.gains[0]);
  // The meters follow the audio; `play` does not wait for them.
  await vi.waitFor(() => expect(next?.meters).toHaveLength(1));
  expect(next?.gains[0]?.connect).toHaveBeenCalledWith(next?.meters[0]);
});

const LOOP = {
  name: "loop",
  url: "asset:///loop.wav",
  muted: false,
  place: { offsetSec: 1.5, loopSec: 2, lengthSec: 2, songSec: 10 },
};

it("plays a layer without a mixer by the start rule: late, looping, cut where the song ends", async () => {
  const player = new StemPlayer(() => undefined);
  await player.play([
    { name: "drums", url: "asset:///drums.wav", muted: false },
    LOOP,
  ]);
  const [ctx] = contexts;
  const [drums, loop] = ctx?.sources ?? [];
  const when = (ctx?.currentTime ?? 0) + 0.05;
  expect(drums?.start).toHaveBeenCalledWith(when, 0);
  // Starts 1.5 s into the song, from the top of the loop, and goes on lapping it.
  expect(loop?.start).toHaveBeenCalledWith(when + 1.5, 0);
  expect(loop?.loop).toBe(true);
  expect(loop?.stop).toHaveBeenCalledWith(when + 10);
  expect(drums?.loop).toBe(false);
  await player.dispose();
});

it("starts a layer part-way into its loop when the transport starts after its offset", async () => {
  const player = new StemPlayer(() => undefined);
  await player.seek(5, []);
  await player.play([LOOP]);
  const loop = contexts[0]?.sources[0];
  const when = (contexts[0]?.currentTime ?? 0) + 0.05;
  // (5 − 1.5) mod 2 = 1.5 s into the loop, and the song has 5 s left.
  expect(loop?.start).toHaveBeenCalledWith(when, 1.5);
  expect(loop?.stop).toHaveBeenCalledWith(when + 5);
  await player.dispose();
});

it("makes a layer that starts after the song's end silent, and a moved layer a new start", async () => {
  const player = new StemPlayer(() => undefined);
  const late = { ...LOOP, place: { ...LOOP.place, offsetSec: 11 } };
  await player.play([late]);
  expect(contexts[0]?.sources[0]?.start).not.toHaveBeenCalled();
  expect(
    player.replace([{ ...LOOP, place: { ...LOOP.place, offsetSec: 1.6 } }]),
  ).toBeDefined();
  await player.dispose();
});

describe("the audio two screens share", () => {
  const stem = (file: string) => ({
    name: "drums",
    url: `asset:///${file}.wav`,
    muted: false,
  });
  /** Four stereo frames of float32. */
  const FILE = 32;

  it("is not read again by the other screen, and a dropped buffer is written again", async () => {
    let made = 0;
    const audio = new BufferCache(
      (numberOfChannels, length, sampleRate) => {
        made++;
        return new FakeBuffer({
          numberOfChannels,
          length,
          sampleRate,
        }) as unknown as AudioBuffer;
      },
      { budget: 2 * FILE },
    );
    const split = new StemPlayer(() => undefined, undefined, audio);
    await split.play([stem("raw")]);
    await split.play([stem("prep")]);
    contexts[0]?.sources[0]?.onended?.();
    split.stop();
    split.forget();
    vi.mocked(fetch).mockClear();

    const other = new StemPlayer(() => undefined, undefined, audio);
    await other.play([stem("prep")]);
    expect(fetch).not.toHaveBeenCalled();
    await other.play([stem("third")]);
    expect(made).toBe(2);
    expect(audio.bytes).toBe(2 * FILE);
    await split.dispose();
    await other.dispose();
  });

  it("is not filled again by a screen that closed while it read ahead", async () => {
    const audio = new BufferCache();
    const player = new StemPlayer(() => undefined, undefined, audio);
    const reading = player.prepare([stem("a"), stem("b")], ["asset:///c.wav"]);
    await player.dispose();
    audio.clear();
    await reading;
    expect(audio.bytes).toBe(0);
    expect(vi.mocked(fetch).mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("keeps a file that still sounds until its source has ended", async () => {
    const audio = new BufferCache(undefined, { budget: FILE });
    const player = new StemPlayer(() => undefined, undefined, audio);
    await player.play([stem("raw")]);
    const [old] = contexts[0]?.sources ?? [];
    await player.play([stem("prep")]);
    expect(old?.buffer).not.toBe(contexts[0]?.sources[1]?.buffer);
    // Both are over the budget, and yet the old one is not given to the next file.
    expect(await audio.get("asset:///other.wav")).not.toBe(old?.buffer);
    old?.onended?.();
    await audio.get("asset:///another.wav");
    vi.mocked(fetch).mockClear();
    await audio.get("asset:///raw.wav");
    expect(fetch).toHaveBeenCalled();
    await player.dispose();
  });
});
