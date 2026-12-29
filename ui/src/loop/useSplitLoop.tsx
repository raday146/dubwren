/**
 * The Drum Loop slot as the Split screen carries it (SPEC §4.8.14): the project's document from
 * the store the project keeps, the loop's file and seam-treated period, and the loop as one more
 * stem of the stems' transport.
 */

import { convertFileSrc } from "@tauri-apps/api/core";
import { useEffect, useSyncExternalStore } from "react";

import type { DocumentState, DocumentStore } from "../documentStore";
import { loopKey, useLayers } from "../mix/useLayers";
import { fileSeconds } from "../mix/rules";
import type { SplitLoop } from "../prep/PrepTracks";
import type { PrepTrack } from "../prep/types";
import { findLoop } from "./drumLoop";

const NOTHING: DocumentState = {
  doc: null,
  error: null,
  canUndo: false,
  canRedo: false,
};
const never = (): (() => void) => () => undefined;

/** `undefined` without a store (a screen with no document to show). */
export function useSplitLoop(
  projectId: string,
  store: DocumentStore | undefined,
  tracks: PrepTrack[] | null,
): SplitLoop | undefined {
  const { doc } = useSyncExternalStore(
    store?.subscribe ?? never,
    store?.snapshot ?? (() => NOTHING),
  );
  // Another screen may have opened the document, but Split shows first.
  useEffect(() => {
    void store?.load();
  }, [store]);
  const layers = useLayers(projectId, doc, (change) => {
    store?.edit(change);
  });
  const track = findLoop(doc);
  if (!store) return undefined;

  const songSec = Math.max(0, ...(tracks ?? []).map((t) => fileSeconds(t.raw)));
  const built = track ? layers.loops.get(track.id) : undefined;
  const ready = track && built?.key === loopKey(track) ? built : null;
  return {
    stem:
      track && ready
        ? {
            name: track.id,
            url: convertFileSrc(ready.path),
            place: {
              offsetSec: track.offsetSec,
              loopSec: ready.periodSec,
              lengthSec: ready.periodSec,
              songSec,
            },
          }
        : null,
    muted: track?.mute ?? false,
    slot: {
      projectId,
      doc,
      store,
      file: track ? (layers.files.get(track.id) ?? null) : null,
      periodSec: ready?.periodSec ?? null,
    },
  };
}
