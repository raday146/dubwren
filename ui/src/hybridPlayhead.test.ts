/** The playhead of a project with a Hybrid Bus (SPEC §4.4.3, H4): D samples behind the graph. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { contexts, FakeGain } from "./prep/fakeAudio";
import { stubAudio } from "./prep/playbackHelpers";
import { StemPlayer } from "./stemPlayer";

beforeEach(stubAudio);
afterEach(() => {
  vi.unstubAllGlobals();
});

const D_SEC = 54 / 44_100;

function playerWith(latencySec?: () => number): StemPlayer {
  return new StemPlayer(() => undefined, {
    rack: () => ({
      strip: () => {
        const node = new FakeGain() as unknown as GainNode;
        return { input: node, gate: node };
      },
      buses: [],
      latencySec,
    }),
    load: (_url, allocate) => Promise.resolve(allocate(2, 4, 44_100)),
  });
}

const stems = [{ name: "drums", url: "drums.wav", muted: false }];

async function heard(latencySec?: () => number): Promise<number> {
  const player = playerWith(latencySec);
  await player.play(stems);
  // Started at 2.05; at 4.05 the graph is 2 s in.
  (contexts.at(-1) as NonNullable<(typeof contexts)[0]>).currentTime = 4.05;
  let seconds = NaN;
  player.watch((s) => (seconds = s))();
  return seconds;
}

it("sits D behind the graph while a bus has a compensation delay", async () => {
  expect(await heard(() => D_SEC)).toBeCloseTo(2 - D_SEC, 9);
});

it("does not move without a bus", async () => {
  expect(await heard()).toBeCloseTo(2, 9);
  expect(await heard(() => 0)).toBeCloseTo(2, 9);
});

it("resumes from what was heard, not from what the graph had reached", async () => {
  const player = playerWith(() => D_SEC);
  await player.play(stems);
  (contexts.at(-1) as NonNullable<(typeof contexts)[0]>).currentTime = 4.05;
  player.pause();
  let seconds = NaN;
  player.watch((s) => (seconds = s))();
  expect(seconds).toBeCloseTo(2 - D_SEC, 9);
});
