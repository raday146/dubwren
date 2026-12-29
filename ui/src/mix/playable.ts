/**
 * What a document's tracks play (SPEC §4.4): shared by the screens that play the mix, Mix and
 * Master, so that both play the same.
 */

import { convertFileSrc } from "@tauri-apps/api/core";

import type {
  HybridBus,
  ProjectDocument,
  Track,
} from "../../../contracts/src/project";
import type { PrepTrack, TrackFile } from "../prep/types";
import { silencedBy, type PlayableStem } from "../stemPlayer";
import { trackName, WORDS } from "../words";
import { fileSeconds } from "./rules";
import { duckStems, type DuckControl } from "./useDuckControl";
import { loopKey, type LoopFile } from "./useLayers";

/** One track as the screen shows it: its settings, its files and what plays. */
export interface MixTrack {
  id: string;
  /** What a person reads. */
  name: string;
  /** The stem, for its colour; `aux` for a layer. */
  stem: string;
  settings: Track;
  /** The prep run's row of a stem track; a layer has none. */
  row: PrepTrack | null;
  /** The file the variant picks. */
  file: TrackFile;
  silenced: ReturnType<typeof silencedBy>;
}

/** The tracks of the document whose files are known. */
export function mixTracks(
  doc: ProjectDocument,
  /** The tracks as the gates hear them (`Guide | Loop`). */
  heard: Track[],
  rows: PrepTrack[],
  layerFiles: ReadonlyMap<string, TrackFile>,
): MixTrack[] {
  const names = new Set(doc.tracks.map((t) => t.id));
  const muted = new Map(heard.map((t) => [t.id, t.mute]));
  const solos = new Set(doc.tracks.filter((t) => t.solo).map((t) => t.id));
  return doc.tracks.flatMap((settings) => {
    const silenced = silencedBy(
      settings.id,
      muted.get(settings.id) ?? settings.mute,
      solos,
      names,
    );
    if (settings.kind === "aux") {
      const file = layerFiles.get(settings.id);
      if (!file) return [];
      return {
        id: settings.id,
        name: settings.drumLoop ? WORDS.drumLoop : settings.name,
        stem: "aux",
        settings,
        row: null,
        file,
        silenced,
      };
    }
    const row = rows.find((r) => r.id === settings.id);
    if (!row) return [];
    const prepped = settings.variant === "prepped" ? row.prepped : null;
    return {
      id: settings.id,
      name: trackName(settings.id),
      stem: row.name,
      settings,
      row,
      file: prepped ?? row.raw,
      silenced,
    };
  });
}

/** Prep keeps the length (ADR 0015), so the raw files say how long the song is. */
export function songSeconds(tracks: MixTrack[]): number {
  return Math.max(
    0,
    ...tracks.flatMap(({ row }) => (row ? [fileSeconds(row.raw)] : [])),
  );
}

/** What the player gets for `tracks` of a song of `duration` seconds. */
export function playableStems(
  tracks: MixTrack[],
  duration: number,
  {
    loops,
    bus,
    control,
    level = () => 1,
  }: {
    loops: ReadonlyMap<string, LoopFile>;
    bus: HybridBus | null | undefined;
    control: DuckControl | null;
    /** The linear level of a stem's own source. */
    level?: (track: MixTrack) => number;
  },
): PlayableStem[] {
  return tracks.flatMap((t): PlayableStem[] => {
    const url = convertFileSrc(t.file.wav);
    if (t.row) return [{ name: t.id, url, muted: false, level: level(t) }];
    // A layer plays where it is placed; a loop plays its seam-treated file, never the raw one,
    // so it waits for that file (§4.4.4).
    const { offsetSec, loop } = t.settings;
    const place = { offsetSec, songSec: duration };
    if (!loop.enabled) {
      const lengthSec = fileSeconds(t.file);
      return [
        {
          name: t.id,
          url,
          muted: false,
          place: { ...place, loopSec: null, lengthSec },
        },
      ];
    }
    const built = loops.get(t.id);
    if (built?.key !== loopKey(t.settings)) return [];
    const { periodSec } = built;
    const loopStem: PlayableStem = {
      name: t.id,
      url: convertFileSrc(built.path),
      muted: false,
      place: { ...place, loopSec: periodSec, lengthSec: periodSec },
    };
    // The key track's duck control file plays with it, from the same place (§4.8.13 step 6).
    return [loopStem, ...duckStems(loopStem, bus, control)];
  });
}
