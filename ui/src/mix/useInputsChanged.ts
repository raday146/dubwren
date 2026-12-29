/**
 * Whether what Auto-Match was made from has changed since (SPEC §4.8.13, `inputsHash`). The hash is
 * the engine's (`hybrid_inputs_hash`), which reads the audio files, so it is asked for again only
 * when something it covers changes in the document, and once a drag has come to rest.
 */

import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";

import type { ProjectDocument } from "../../../contracts/src/project";
import { loopKey } from "./useLayers";

const REST_MS = 300;

/** What the hash covers, as the document names it; `null` when there is no match to compare. */
function covered(doc: ProjectDocument): string | null {
  const bus = doc.hybridBus;
  const loop = doc.tracks.find((t) => t.id === bus?.keyTrackId);
  const guide = doc.tracks.find((t) => t.id === loop?.drumLoop?.guideTrackId);
  if (!bus?.autoMatch || !loop || !guide) return null;
  return JSON.stringify([
    doc.source.sha256,
    // A new prep run may write other audio under the same names.
    doc.prep,
    doc.separation,
    guide.variant,
    guide.file,
    guide.preppedFile,
    loopKey(loop),
    loop.offsetSec,
    doc.bpm.value,
    doc.bpm.firstBeatSec,
  ]);
}

export function useInputsChanged(doc: ProjectDocument): boolean {
  const key = covered(doc);
  const [answer, setAnswer] = useState<{ key: string; hash: string } | null>(
    null,
  );
  useEffect(() => {
    if (key === null) return;
    let stale = false;
    const timer = setTimeout(() => {
      invoke<string>("hybrid_inputs_hash", { doc })
        .then((hash) => {
          if (!stale) setAnswer({ key, hash });
        })
        .catch((err: unknown) => {
          console.warn("Auto-Match's inputs could not be compared:", err);
        });
    }, REST_MS);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
    // `key` names exactly what the hash covers; the document is only what is sent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return (
    answer !== null &&
    answer.key === key &&
    answer.hash !== doc.hybridBus?.autoMatch?.inputsHash
  );
}
