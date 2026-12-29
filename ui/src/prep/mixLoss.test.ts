/** What a switch to another choice takes out of the mix, as `prep/state.rs` `apply` does it. */
import { describe, expect, it } from "vitest";

import type { ProjectDocument, Track } from "../../../contracts/src/project";
import { mixLoss } from "./mixLoss";
import type { PrepPreset } from "./types";

function track(id: string, over: Partial<Track> = {}): Track {
  return {
    id,
    kind: "stem",
    name: id.replace(".guide", ""),
    file: `stems/k/${id}.wav`,
    preppedFile: `stems/k/prep/${id}.wav`,
    variant: "prepped",
    color: "stem.other",
    trimDb: 0,
    faderDb: 0,
    pan: 0,
    hpf: { enabled: false, freqHz: 20 },
    lpf: { enabled: false, freqHz: 20_000 },
    mute: id.endsWith(".guide"),
    solo: false,
    offsetSec: 0,
    loop: { enabled: false },
    ...over,
  };
}

const doc = (tracks: Track[], over: object = {}): ProjectDocument =>
  ({
    prep: { presetId: "drum-replace-prep" },
    tracks,
    hybridBus: null,
    ...over,
  }) as unknown as ProjectDocument;

const preset = (id: string, stems: string[]): PrepPreset =>
  ({
    id,
    outputs: stems.map((stem) => ({ stem, role: "main", chain: [] })),
  }) as unknown as PrepPreset;

const RAW = preset("raw", ["drums", "bass"]);

it("is nothing for a mix nobody has touched, however many rows go", () => {
  const untouched = doc([track("no_drums"), track("drums.guide")]);
  expect(mixLoss(untouched, RAW)).toEqual({ rows: [], toPrep: [] });
});

it("names each row that goes, by its name on screen, with what was set on it", () => {
  const mixed = doc([
    track("no_drums", {
      faderDb: -3,
      pan: 0.2,
      hpf: { enabled: true, freqHz: 40 },
    }),
    track("drums.guide", { mute: false }),
    track("bass", { faderDb: -9 }),
    track("rain", { kind: "aux", faderDb: -20 }),
  ]);
  expect(mixLoss(mixed, RAW)).toEqual({
    rows: [
      { name: "Music", settings: ["level", "pan", "filters"] },
      { name: "Old drums", settings: ["Mute and Solo"] },
    ],
    toPrep: [],
  });
});

describe("the Hybrid Bus", () => {
  /** The bus the core makes with the first loop (`create_bus`), then what the user did. */
  const bussed = (over: object): ProjectDocument =>
    doc([track("no_drums"), track("vocals")], {
      hybridBus: {
        members: ["no_drums", "loop"],
        duckTargetIds: ["no_drums"],
        inserts: {},
        room: { sends: { no_drums: -18, loop: -18 } },
        touched: [],
        ...over,
      },
    });
  const lost = (over: object): string[] =>
    mixLoss(bussed(over), RAW).rows.map(
      (r) => `${r.name}: ${r.settings.join()}`,
    );

  it("is no loss as the core set it up", () => {
    expect(lost({})).toEqual([]);
    // The loop's own values are the loop's, which stays.
    expect(lost({ touched: ["/hybridBus/inserts/loop/balanceDb"] })).toEqual(
      [],
    );
  });

  it("counts for a track whose place in it, or values, the user set", () => {
    const touched = ["/hybridBus/members"];
    expect(lost({ touched, members: ["no_drums", "loop", "vocals"] })).toEqual([
      "Vocals: Hybrid Bus settings",
    ]);
    expect(lost({ touched, members: ["loop"] })).toEqual([
      "Music: Hybrid Bus settings",
    ]);
    expect(lost({ touched: ["/hybridBus/room/sends/no_drums"] })).toEqual([
      "Music: Hybrid Bus settings",
    ]);
    expect(
      lost({ touched: ["/hybridBus/inserts/vocals/tone/lowGainDb"] }),
    ).toEqual(["Vocals: Hybrid Bus settings"]);
  });
});

it("says which rows that stay go back from Raw to Prep, whatever the choice", () => {
  const raw = doc([
    track("bass", { variant: "raw" }),
    track("drums", { variant: "raw", preppedFile: undefined }),
  ]);
  expect(mixLoss(raw, RAW)).toEqual({ rows: [], toPrep: ["Bass"] });
  expect(
    mixLoss({ ...raw, prep: { presetId: "raw" } } as ProjectDocument, RAW),
  ).toEqual({ rows: [], toPrep: ["Bass"] });
});
