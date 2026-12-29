/** What a song's card in the Library shows (SPEC §5.3). */
import { convertFileSrc } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";

import { displayLevel } from "./dbScale";
import type { Song } from "./Library";
import { columnsFor, parsePeaks } from "./peaks";

/** The card's state; the id picks its waveform's colour. */
export function songState(
  song: Pick<Song, "stemCount" | "hasGuide" | "hasDrumLoop">,
): { id: "new" | "split" | "waiting" | "ready"; text: string } {
  if (song.hasDrumLoop)
    return { id: "ready", text: "New drums in, ready to mix" };
  if (song.hasGuide)
    return { id: "waiting", text: "Drums out, waiting for your loop" };
  if (song.stemCount !== null)
    return {
      id: "split",
      text: `Split into ${String(song.stemCount)} stems`,
    };
  return { id: "new", text: "Not split yet" };
}

/**
 * Each song's name by `projectDir`: "(2)", "(3)" for a name already taken, the oldest first. A
 * number that would repeat another song's own name is skipped.
 */
export function nameSongs(
  songs: Pick<Song, "projectDir" | "name" | "importedAt">[],
): Map<string, string> {
  const own = new Set(songs.map((song) => song.name));
  const taken = new Set<string>();
  const names = new Map<string, string>();
  const byAge = [...songs].sort(
    (a, b) =>
      a.importedAt - b.importedAt || (a.projectDir < b.projectDir ? -1 : 1),
  );
  for (const song of byAge) {
    let name = song.name;
    for (let n = 2; taken.has(name) || (n > 2 && own.has(name)); n++)
      name = `${song.name} (${String(n)})`;
    taken.add(name);
    names.set(song.projectDir, name);
  }
  return names;
}

const BARS = 180;
const MID = 38;

/** The peak file's two channels as one row of bars, in a 900 × 76 box. */
export function wavePath(bytes: ArrayBuffer): string {
  const channels = parsePeaks(bytes, 2).map((c) => columnsFor(c, BARS));
  return Array.from({ length: BARS }, (_, i) => {
    const level = Math.max(
      ...channels.flatMap((c) =>
        [c[i * 2] ?? 0, c[i * 2 + 1] ?? 0].map(Math.abs),
      ),
    );
    const half = Math.max(1, displayLevel(level) * (MID - 2));
    return `M${String(i * 5 + 2)} ${(MID - half).toFixed(1)}V${(MID + half).toFixed(1)}`;
  }).join("");
}

const FLAT = `M0 ${String(MID)}H900`;

export function SongWave({ path }: { path: string | null }): React.JSX.Element {
  const [drawn, setDrawn] = useState(FLAT);
  useEffect(() => {
    if (path === null) return;
    let alive = true;
    fetch(convertFileSrc(path))
      .then((response) => {
        if (!response.ok) throw new Error(response.statusText);
        return response.arrayBuffer();
      })
      .then((bytes) => {
        if (alive) setDrawn(wavePath(bytes));
      })
      // The cache may be gone by now: the line stays flat.
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [path]);
  return (
    <svg
      className="song-wave"
      viewBox="0 0 900 76"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <path
        d={drawn}
        // The box is stretched; the bars may be, a lone line should not get thicker.
        vectorEffect={drawn === FLAT ? "non-scaling-stroke" : undefined}
      />
    </svg>
  );
}
