/** `StemPlayer` playing into a mixer: a file changes under it without a gap (§4.8.8). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { contexts, FakeGain } from "./prep/fakeAudio";
import { stubAudio } from "./prep/playbackHelpers";
import { StemPlayer, type PlayableStem, type Rack } from "./stemPlayer";

beforeEach(stubAudio);
afterEach(() => {
  vi.unstubAllGlobals();
});

const stem = (name: string, url = `${name}.raw`, level = 1) => ({
  name,
  url,
  level,
  muted: false,
});

/** A mixer whose files decode when the test says so. */
function mixer(more: Partial<Rack> = {}) {
  const loads = new Map<string, () => void>();
  const gates = new Map<string, FakeGain>();
  const loaded: string[] = [];
  /** The control params of the duck targets whose bus has loaded (§4.8.13). */
  const controls = new Map<string, AudioParam>();
  let immediate = true;
  let onBusReady = (): void => undefined;
  const player = new StemPlayer(() => undefined, {
    rack: (_ctx, ready) => {
      onBusReady = ready;
      return {
        strip: (name) => {
          const gate = gates.get(name) ?? new FakeGain();
          gates.set(name, gate);
          const node = gate as unknown as GainNode;
          return { input: node, gate: node };
        },
        buses: [["master", new FakeGain() as unknown as AudioNode]],
        duckControl: (id) => controls.get(id),
        ...more,
      };
    },
    load: async (url, allocate) => {
      if (!immediate) {
        await new Promise<void>((done) => loads.set(url, done));
      }
      loaded.push(url);
      return allocate(2, 4, 44_100);
    },
  });
  return {
    player,
    loaded,
    /** The bus has loaded and `id` is a duck target: its control param exists. */
    ready: (id: string): AudioParam => {
      const param = new FakeGain().gain as unknown as AudioParam;
      controls.set(id, param);
      return param;
    },
    /** The bus's worklet finishes loading by itself, with `id` a member: the graph says so. */
    busLoaded: (id: string): AudioParam => {
      const param = new FakeGain().gain as unknown as AudioParam;
      controls.set(id, param);
      onBusReady();
      return param;
    },
    hold: () => {
      immediate = false;
    },
    decode: async (url: string) => {
      await vi.waitFor(() => expect(loads.has(url)).toBe(true));
      loads.get(url)?.();
      await new Promise((done) => setTimeout(done));
    },
    context: () => contexts[0] as NonNullable<(typeof contexts)[0]>,
  };
}

it("keeps playing the old file while the new one decodes, then crossfades", async () => {
  const { player, hold, decode, context } = mixer();
  await player.play([stem("drums"), stem("bass")]);
  const ctx = context();
  const [drums, bass] = ctx.sources;
  hold();
  ctx.currentTime = 5;
  void player.update([stem("drums", "drums.prep"), stem("bass")]);
  expect(ctx.sources).toHaveLength(2);
  expect(drums?.stop).not.toHaveBeenCalled();

  ctx.currentTime = 6;
  await decode("drums.prep");
  const next = ctx.sources[2];
  // The first start was at 2.05 from 0: at 6.05 the position is 4.
  expect(next?.start).toHaveBeenCalledWith(6.05, 4);
  expect(drums?.stop.mock.lastCall?.[0]).toBeCloseTo(6.065);
  expect(bass?.stop).not.toHaveBeenCalled();
});

it("does not switch to a file that is no longer wanted", async () => {
  const { player, hold, decode, context } = mixer();
  await player.play([stem("drums")]);
  hold();
  void player.update([stem("drums", "drums.prep")]);
  void player.update([stem("drums")]);
  await decode("drums.prep");
  expect(context().sources).toHaveLength(1);
});

it("starts nothing for a switch that decodes after a pause", async () => {
  const { player, hold, decode, context } = mixer();
  await player.play([stem("drums")]);
  hold();
  void player.update([stem("drums", "drums.prep")]);
  player.pause();
  await decode("drums.prep");
  expect(context().sources).toHaveLength(1);
});

it("applies a switch made while play was still loading", async () => {
  const { player, hold, decode, context } = mixer();
  hold();
  const playing = player.play([stem("drums")]);
  void player.update([stem("drums", "drums.prep")]);
  await decode("drums.raw");
  await decode("drums.prep");
  await playing;
  expect(context().sources).toHaveLength(2);
});

it("follows a new set of tracks while playing", async () => {
  const { player, context } = mixer();
  await player.play([stem("drums"), stem("bass")]);
  const ctx = context();
  const [drums, bass] = ctx.sources;
  ctx.currentTime = 6;
  await player.update([stem("bass"), stem("no_drums")]);
  expect(drums?.stop.mock.lastCall?.[0]).toBeCloseTo(6.065);
  expect(bass?.stop).not.toHaveBeenCalled();
  expect(ctx.sources).toHaveLength(3);
  expect(ctx.sources[2]?.start).toHaveBeenCalledWith(6.05, 4);
});

it("follows when every track is replaced, and replaced again while decoding", async () => {
  const { player, hold, decode, context } = mixer();
  await player.play([stem("drums")]);
  hold();
  void player.update([stem("no_drums")]);
  void player.update([stem("vocals")]);
  // One file decodes at a time, in the order asked.
  await decode("no_drums.raw");
  await decode("vocals.raw");
  expect(context().sources).toHaveLength(2);
  expect(player.playing).toBe(true);
});

it("ramps a voice to a new level without restarting it", async () => {
  const { player, context } = mixer();
  await player.play([stem("drums")]);
  await player.update([stem("drums", "drums.raw", 0.5)]);
  const ctx = context();
  expect(ctx.sources).toHaveLength(1);
  const level = ctx.gains.at(-1);
  expect(level?.gain.setTargetAtTime).toHaveBeenLastCalledWith(0.5, 2, 0.01);
});

it("leaves the gates to the mixer", async () => {
  const { player, context } = mixer();
  await player.play([stem("drums")]);
  player.setMute("drums", true);
  expect(context().gains[0]?.gain.setTargetAtTime).not.toHaveBeenCalled();
});

it("reads ahead what will play, then the other files", async () => {
  const { player, loaded } = mixer();
  await player.prepare([stem("drums"), stem("bass")], ["drums.prep"]);
  expect(loaded).toEqual(["drums.raw", "bass.raw", "drums.prep"]);
});

// Aux layers (§4.4.4): the start rule, and the loop file played as a loop.
const layer = (
  name: string,
  place: Partial<NonNullable<PlayableStem["place"]>> = {},
): PlayableStem => ({
  ...stem(name),
  place: {
    offsetSec: 0,
    loopSec: null,
    lengthSec: 4,
    songSec: 10,
    ...place,
  },
});

it("starts a layer at its offset, from the start of its file", async () => {
  const { player, context } = mixer();
  await player.play([stem("drums"), layer("rain", { offsetSec: 3 })]);
  const rain = context().sources[1];
  // `play` starts at 2.05 on the context clock; the layer waits 3 s.
  expect(rain?.start).toHaveBeenCalledWith(5.05, 0);
  expect(rain?.stop).toHaveBeenCalledWith(2.05 + 10);
});

it("starts a layer part-way into its file when playing from after its offset", async () => {
  const { player, context } = mixer();
  player.seek(5, []);
  await player.play([stem("drums"), layer("rain", { offsetSec: 3 })]);
  expect(context().sources[1]?.start).toHaveBeenCalledWith(2.05, 2);
});

it("loops a looping layer from (t − offset) mod its period, and cuts it at the song's end", async () => {
  const { player, context } = mixer();
  player.seek(6, []);
  await player.play([
    stem("drums"),
    layer("kit", { offsetSec: 1, loopSec: 4, lengthSec: 4 }),
  ]);
  const kit = context().sources[1];
  expect(kit?.loop).toBe(true);
  expect(kit?.start).toHaveBeenCalledWith(2.05, 1);
  expect(kit?.stop).toHaveBeenCalledWith(2.05 + 4);
});

it("plays nothing of a layer that has ended before the position", async () => {
  const { player, context } = mixer();
  player.seek(8, []);
  await player.play([stem("drums"), layer("rain", { lengthSec: 2 })]);
  expect(context().sources).toHaveLength(1);
});

it("restarts a layer at the new offset when it is moved while playing", async () => {
  const { player, context } = mixer();
  await player.play([stem("drums"), layer("rain", { offsetSec: 3 })]);
  const ctx = context();
  const [, old] = ctx.sources;
  ctx.currentTime = 4;
  await player.update([stem("drums"), layer("rain", { offsetSec: 6 })]);
  expect(old?.stop.mock.lastCall?.[0]).toBeCloseTo(4.065);
  // 4.05 on the clock is 2 s into the song: the layer is 4 s away.
  expect(ctx.sources[2]?.start).toHaveBeenCalledWith(8.05, 0);
});

describe("a loop range (§4.4.7)", () => {
  const stems = [stem("drums"), stem("bass")];
  const at = (player: StemPlayer): number => {
    let seconds = -1;
    player.watch((s) => {
      seconds = s;
    })();
    return seconds;
  };

  it("loops every source over the range, and the position stays inside it", async () => {
    const { player, context } = mixer();
    player.setLoop({ startSec: 4, endSec: 6 });
    void player.seek(4, stems);
    await player.play(stems);
    const ctx = context();
    for (const source of ctx.sources) {
      expect(source).toMatchObject({ loop: true, loopStart: 4, loopEnd: 6 });
      expect(source.start).toHaveBeenCalledWith(2.05, 4);
    }
    // Five seconds on from 4 s is 9 s, which is 5 s after two laps of the range.
    ctx.currentTime = 2.05 + 5;
    expect(at(player)).toBe(5);
  });

  it("applies to what already plays, and ends with clearing it", async () => {
    const { player, context } = mixer();
    await player.play(stems);
    const ctx = context();
    ctx.currentTime = 3.05; // 1 s in
    player.setLoop({ startSec: 0.5, endSec: 1.5 });
    expect(ctx.sources.every((s) => s.loop && s.loopEnd === 1.5)).toBe(true);
    ctx.currentTime = 4.05; // 1 s later: 0.5 s to the end of the range, 0.5 s into the next lap
    expect(at(player)).toBeCloseTo(1, 6);
    player.setLoop(null);
    expect(ctx.sources.every((s) => !s.loop)).toBe(true);
    ctx.currentTime = 4.55;
    expect(at(player)).toBeCloseTo(1.5, 6);
  });

  it("loops a voice that a switch brings in", async () => {
    const { player, context } = mixer();
    await player.play(stems);
    player.setLoop({ startSec: 0, endSec: 2 });
    await player.update([stem("drums", "drums.prep"), stem("bass")]);
    await new Promise((done) => setTimeout(done));
    const added = context().sources.at(-1);
    expect(added).toMatchObject({ loop: true, loopStart: 0, loopEnd: 2 });
  });

  describe("with layers", () => {
    const rain = layer("rain", { lengthSec: 10 });
    afterEach(() => {
      vi.useRealTimers();
    });
    const starts = (source?: { start: { mock: { lastCall?: unknown[] } } }) =>
      source?.start.mock.lastCall;
    /** Playing the range 4–6 s from its start; a lap is 2 s, the first one at 4.05 on the clock. */
    async function lapping() {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const m = mixer();
      m.player.setLoop({ startSec: 4, endSec: 6 });
      void m.player.seek(4, []);
      await m.player.play([stem("drums"), rain]);
      return m;
    }

    it("starts a layer again by the start rule at each lap, so it stays with the stems", async () => {
      const { player, context } = await lapping();
      const ctx = context();
      const [drums, first] = ctx.sources;
      expect(first?.start).toHaveBeenCalledWith(2.05, 4);

      ctx.currentTime = 3.9;
      vi.advanceTimersByTime(100);
      const lap = ctx.sources[2];
      expect(starts(lap)).toEqual([expect.closeTo(4.05, 9), 4]);
      expect(first?.stop.mock.lastCall?.[0]).toBeCloseTo(4.05, 9);
      // The stems loop by themselves; the lap is not scheduled twice.
      vi.advanceTimersByTime(300);
      expect(ctx.sources).toHaveLength(3);
      expect(drums?.start).toHaveBeenCalledTimes(1);

      ctx.currentTime = 5.95;
      vi.advanceTimersByTime(100);
      expect(starts(ctx.sources[3])).toEqual([expect.closeTo(6.05, 9), 4]);
      expect(lap?.stop.mock.lastCall?.[0]).toBeCloseTo(6.05, 9);
      player.pause();
    });

    it("waits for a layer's offset again in each lap", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const { player, context } = mixer();
      player.setLoop({ startSec: 4, endSec: 6 });
      void player.seek(4, []);
      await player.play([stem("drums"), layer("kit", { offsetSec: 5 })]);
      const ctx = context();
      ctx.currentTime = 3.9;
      vi.advanceTimersByTime(100);
      // The lap restarts at 4 s of the song: the layer is a second away, as in the first lap.
      expect(starts(ctx.sources[2])).toEqual([expect.closeTo(5.05, 9), 0]);
      player.pause();
    });

    it("takes back a lap that was scheduled when the loop ends", async () => {
      const { player, context } = await lapping();
      const ctx = context();
      const [, first] = ctx.sources;
      ctx.currentTime = 3.9;
      vi.advanceTimersByTime(100);
      player.setLoop(null);
      expect(ctx.sources[2]?.stop).toHaveBeenCalledWith(0);
      expect(first?.stop.mock.lastCall?.[0]).toBe(8.05);
      ctx.currentTime = 5.95;
      vi.advanceTimersByTime(500);
      expect(ctx.sources).toHaveLength(3);
      player.pause();
    });

    it("stops lapping when the transport pauses", async () => {
      const { player, context } = await lapping();
      const ctx = context();
      player.pause();
      ctx.currentTime = 3.9;
      vi.advanceTimersByTime(500);
      expect(ctx.sources).toHaveLength(2);
    });
  });
});

// The duck's control file (§4.8.13 step 6): played with the key track's place, into the duck
// target's control param, by the same code as the aux layer.
describe("a duck control file", () => {
  const place = { offsetSec: 1, loopSec: 4, lengthSec: 4 };
  const kit = layer("kit", place);
  const duck = (): PlayableStem => ({
    ...layer("duck:no_drums", place),
    url: "kit.duck",
    duckTarget: "no_drums",
  });
  const stems = (): PlayableStem[] => [stem("no_drums"), kit, duck()];
  /** The key voice and the control voice: the last two sources, in the order of `stems`. */
  const voices = (ctx: ReturnType<ReturnType<typeof mixer>["context"]>) => {
    const [key, control] = ctx.sources.slice(-2);
    return { key, control, controlGain: ctx.gains.at(-1) };
  };
  const timing = (source: unknown) => {
    const s = source as ReturnType<
      ReturnType<typeof mixer>["context"]
    >["sources"][number];
    return {
      start: s.start.mock.lastCall,
      stop: s.stop.mock.lastCall,
      loop: s.loop,
    };
  };

  it("starts with the key track's when, offset, loop and cut, into the control param", async () => {
    const { player, context, ready } = mixer();
    const param = ready("no_drums");
    player.seek(6, []);
    await player.play(stems());
    const { key, control, controlGain } = voices(context());
    expect(timing(control)).toEqual(timing(key));
    expect(timing(control)).toEqual({
      start: [2.05, 1],
      stop: [2.05 + 4],
      loop: true,
    });
    expect(controlGain?.connect).toHaveBeenCalledWith(param);
    // Not into the strip of a track: the curve is not sound.
    expect(controlGain?.connect).not.toHaveBeenCalledWith(
      expect.objectContaining({ gain: expect.anything() }),
    );
  });

  it("waits for the key track's offset like the key track", async () => {
    const { player, context, ready } = mixer();
    ready("no_drums");
    await player.play(stems());
    const { key, control } = voices(context());
    expect(timing(control).start).toEqual([3.05, 0]);
    expect(timing(control)).toEqual(timing(key));
  });

  it("plays nothing while the bus has not loaded, and joins the key track at its place once it has", async () => {
    const { player, context, ready } = mixer();
    await player.play(stems());
    const ctx = context();
    // No param yet: no control voice (and no strip lookup that would throw).
    expect(ctx.sources).toHaveLength(2);
    ready("no_drums");
    ctx.currentTime = 4;
    await player.update(stems());
    const control = ctx.sources[2];
    // 4.05 on the clock is 2 s into the song: 1 s into the loop, as the key track is.
    expect(control?.start).toHaveBeenCalledWith(4.05, 1);
    expect(control?.loop).toBe(true);
  });

  it("starts by itself, at the current position, when the bus finishes loading during playback", async () => {
    const { player, context, busLoaded } = mixer();
    await player.play(stems());
    const ctx = context();
    expect(ctx.sources).toHaveLength(2);
    ctx.currentTime = 4;
    // No `update` from the screen: the graph's own load-complete call is all there is.
    const param = busLoaded("no_drums");
    await vi.waitFor(() => expect(ctx.sources).toHaveLength(3));
    const control = ctx.sources[2];
    expect(control?.start).toHaveBeenCalledWith(4.05, 1);
    expect(control?.loop).toBe(true);
    expect(ctx.gains.at(-1)?.connect).toHaveBeenCalledWith(param);
  });

  it("starts again with the key track after a seek, a pause and a resume", async () => {
    const { player, context, ready } = mixer();
    ready("no_drums");
    await player.play(stems());
    const ctx = context();
    ctx.currentTime = 3;
    await player.seek(8, stems());
    let now = voices(ctx);
    expect(timing(now.control)).toEqual(timing(now.key));
    // 8 s into the song is 7 s into the file's second lap: 3 s into the loop.
    expect(now.control?.start).toHaveBeenCalledWith(3.05, 3);

    ctx.currentTime = 5;
    player.pause();
    const sounding = voices(ctx);
    expect(sounding.control?.stop).toHaveBeenCalled();
    await player.play(stems());
    now = voices(ctx);
    expect(now.control).not.toBe(sounding.control);
    expect(timing(now.control)).toEqual(timing(now.key));
  });

  it("laps with the key track, from the same place in the loop", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const { player, context, ready } = mixer();
      ready("no_drums");
      player.setLoop({ startSec: 4, endSec: 6 });
      void player.seek(4, []);
      await player.play(stems());
      const ctx = context();
      ctx.currentTime = 3.9;
      vi.advanceTimersByTime(100);
      const { key, control } = voices(ctx);
      expect(ctx.sources).toHaveLength(5);
      expect(timing(control)).toEqual(timing(key));
      expect(control?.start.mock.lastCall?.[0]).toBeCloseTo(4.05, 9);
      player.pause();
    } finally {
      vi.useRealTimers();
    }
  });
});

it("tells the rack where the song is, at every start and when a loop changes", async () => {
  const moved = vi.fn();
  const { player, context } = mixer({ moved });
  player.seek(8, []);
  await player.play([stem("drums")]);
  expect(moved).toHaveBeenLastCalledWith(2.05, 8);
  context().currentTime = 3.05;
  const range = { startSec: 4, endSec: 20 };
  player.setLoop(range);
  expect(moved).toHaveBeenLastCalledWith(3.05, 9);
});
