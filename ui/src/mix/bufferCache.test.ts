/** Decoded audio within a memory budget: one load at a time, least recently used goes first. */
import { expect, it, vi } from "vitest";

import { BufferCache, type Loader } from "./bufferCache";

/** Every file is 10 stereo frames: 80 bytes. */
function loader() {
  let loading = 0;
  const seen: string[] = [];
  let most = 0;
  const load: Loader = vi.fn(async (url, allocate) => {
    most = Math.max(most, ++loading);
    await Promise.resolve();
    const buffer = allocate(2, 10, 44_100);
    loading--;
    if (buffer) seen.push(url);
    return buffer;
  });
  return { load, seen, most: () => most };
}

const create = (channels: number, frames: number, rate: number) =>
  ({
    numberOfChannels: channels,
    length: frames,
    sampleRate: rate,
  }) as AudioBuffer;

it("decodes a file once, and one file at a time", async () => {
  const { load, seen, most } = loader();
  const cache = new BufferCache(create, { load, budget: 1000 });
  const [a, b, again] = await Promise.all(["a", "b", "a"].map(cache.get));
  expect(again).toBe(a);
  expect(b).not.toBe(a);
  expect(seen).toEqual(["a", "b"]);
  expect(most()).toBe(1);
  expect(cache.bytes).toBe(160);
});

it("drops the least recently used file, never a pinned one", async () => {
  const { load, seen } = loader();
  const sizes: number[] = [];
  const cache = new BufferCache(create, {
    load,
    budget: 240,
    onSize: (bytes) => sizes.push(bytes),
  });
  cache.pin(["a"]);
  await cache.get("a");
  await cache.get("b");
  await cache.get("c");
  await cache.get("b"); // now `c` is the stalest
  await cache.get("d");
  await cache.get("b");
  await cache.get("a");
  expect(seen).toEqual(["a", "b", "c", "d"]);
  await cache.get("c");
  expect(seen).toEqual(["a", "b", "c", "d", "c"]);
  expect(Math.max(...sizes)).toBe(240);
});

it("keeps every pinned file, over budget or not", async () => {
  const { load } = loader();
  const cache = new BufferCache(create, { load, budget: 100 });
  cache.pin(["a", "b"]);
  await cache.get("a");
  await cache.get("b");
  expect(cache.bytes).toBe(160);
});

// Waiting for the garbage collector to take a dropped buffer doubles the memory held.
it("reads the next file into the buffer it drops, when the shape is the same", async () => {
  const { load } = loader();
  const made = vi.fn(create);
  const cache = new BufferCache(made, { load, budget: 160 });
  const a = await cache.get("a");
  await cache.get("b");
  expect(await cache.get("c")).toBe(a);
  expect(made).toHaveBeenCalledTimes(2);
  expect(cache.bytes).toBe(160);
});

it("preloads only into free room", async () => {
  const { load, seen } = loader();
  const cache = new BufferCache(create, { load, budget: 200 });
  await cache.get("a");
  await cache.preload("b");
  await cache.preload("c");
  expect(seen).toEqual(["a", "b"]);
  expect(cache.bytes).toBe(160);
});

it("tries a failed load again, and forgets everything when cleared", async () => {
  const { load } = loader();
  vi.mocked(load).mockRejectedValueOnce(new Error("gone"));
  const cache = new BufferCache(create, { load, budget: 1000 });
  await expect(cache.get("a")).rejects.toThrow("gone");
  await cache.get("a");
  expect(cache.bytes).toBe(80);
  const late = cache.get("b");
  cache.clear();
  await late;
  expect(cache.bytes).toBe(0);
});

// An exact preview is of no use once another one is made.
it("writes the next file into a retired one's buffer, with room left, but not while it plays", async () => {
  const { load } = loader();
  const made = vi.fn(create);
  const cache = new BufferCache(made, { load, budget: 1000 });
  const old = await cache.get("old");
  cache.pin(["old"]);
  cache.retire("old");
  const next = await cache.get("next");
  expect(next).not.toBe(old);
  cache.pin(["next"]);
  expect(await cache.get("later")).toBe(old);
  expect(made).toHaveBeenCalledTimes(2);
  expect(cache.bytes).toBe(160);
  // Its audio is gone: it is read again.
  expect(await cache.get("old")).not.toBe(old);
});

it("drops a retired file before an older one that may be asked for again", async () => {
  const { load, seen } = loader();
  const cache = new BufferCache(create, { load, budget: 160 });
  await cache.get("stem");
  await cache.get("preview");
  cache.retire("preview");
  await cache.get("next");
  await cache.get("stem");
  expect(seen).toEqual(["stem", "preview", "next"]);
});
