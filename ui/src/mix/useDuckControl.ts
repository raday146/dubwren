/**
 * The duck's control file in the app (SPEC §4.8.13 step 6): the engine builds it from the key
 * track's seam-treated loop, and the player plays it into each duck target's control param with
 * the key track's own place, so it cannot drift from the loop.
 */

import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";

import type {
  HybridBus,
  ProjectDocument,
} from "../../../contracts/src/project";
import type { PlayableStem } from "../stemPlayer";
import { loopKey } from "./useLayers";
import { SAMPLE_RATE } from "./rules";

/** What `hybrid_build_control` returns (`hybrid.buildControl`, A.3). */
interface BuiltControl {
  controlFile: string;
  periodSamples: number;
}

/** The control file of the key track: one loop period of `c(t)`. */
export interface DuckControl {
  /** What it was built for; a change builds it again. */
  key: string;
  path: string;
  periodSec: number;
}

/**
 * The key track and what the file's hash covers: its file and loop region, and the four duck
 * parameters. `null` when nothing would play the file.
 */
function wanted(
  doc: ProjectDocument | null,
): { trackId: string; key: string } | null {
  const bus = doc?.hybridBus;
  const key = doc?.tracks.find((t) => t.id === bus?.keyTrackId);
  if (!bus || !key || key.kind !== "aux" || !key.loop.enabled) return null;
  if (bus.duckTargetIds.length === 0) return null;
  const { depthDb, crossoverHz, releaseMs, lookaheadMs } = bus.duck;
  return {
    trackId: key.id,
    key: JSON.stringify([
      loopKey(key),
      depthDb,
      crossoverHz,
      releaseMs,
      lookaheadMs,
    ]),
  };
}

export function useDuckControl(doc: ProjectDocument | null): {
  /** The file of what the document asks now; `null` while it is built, or when none is wanted. */
  control: DuckControl | null;
  error: string | null;
} {
  const ask = wanted(doc);
  const key = ask?.key ?? null;
  const [built, setBuilt] = useState<DuckControl | null>(null);
  const [failed, setFailed] = useState<{ key: string; message: string } | null>(
    null,
  );

  useEffect(() => {
    const trackId = ask?.trackId;
    if (key === null || !trackId) return;
    let stale = false;
    invoke<BuiltControl>("hybrid_build_control", {
      doc,
      trackId,
    })
      .then((file) => {
        if (stale) return;
        setBuilt({
          key,
          path: file.controlFile,
          periodSec: file.periodSamples / SAMPLE_RATE,
        });
      })
      .catch((err: unknown) => {
        if (!stale) setFailed({ key, message: String(err) });
      });
    return () => {
      stale = true;
    };
    // `key` names exactly what a build depends on; the document is only what is sent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return {
    control: built?.key === key ? built : null,
    error: failed?.key === key ? failed.message : null,
  };
}

/**
 * What plays the control file: one voice per duck target, with the **key stem's own** `place`
 * (§4.4.4), so the player starts, loops and laps it as it does the key track. Nothing for any other
 * track, or while the file is not built.
 */
export function duckStems(
  keyStem: PlayableStem,
  bus: HybridBus | null | undefined,
  control: DuckControl | null,
): PlayableStem[] {
  if (!bus || !control || keyStem.name !== bus.keyTrackId) return [];
  return bus.duckTargetIds.map((target) => ({
    name: `duck:${target}`,
    url: convertFileSrc(control.path),
    muted: false,
    place: keyStem.place,
    duckTarget: target,
  }));
}
