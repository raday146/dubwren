/**
 * "Check the song" (SPEC §4.7.7): the job, its last result, and whether the song has changed since.
 * The song keeps this, not the Master screen: a warning can send the user to Mix and back.
 */

import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";

import type {
  MasterChain,
  ProjectDocument,
} from "../../../contracts/src/project";
import type { DocumentStore } from "../documentStore";
import { useBusJob, type BusJobState } from "../mix/useBusJob";
import type { MixCheckResult } from "./checks";
import { soundOf, stable } from "./level";
import { NEVER_MASTERED } from "./presets";

const REST_MS = 300;

/** What the core's id covers, as the document names it. */
function covered(doc: ProjectDocument): string {
  return stable([
    soundOf(doc, doc.master ?? NEVER_MASTERED),
    // The old drums, which the timing is compared with, may be another file under the same name.
    doc.bpm,
    doc.prep,
    doc.separation,
  ]);
}

export interface MixCheck {
  state: BusJobState;
  last: {
    result: MixCheckResult;
    /** The loudness that was wanted then. */
    target: MasterChain["loudnessTarget"];
    covered: string;
  } | null;
  start: () => void;
}

export function useMixCheck(projectId: string, store: DocumentStore): MixCheck {
  const { state, start } = useBusJob<MixCheckResult>(
    "mix_check",
    projectId,
    store,
  );
  const [last, setLast] = useState<MixCheck["last"]>(null);
  return {
    state,
    last,
    start: () => {
      start({}, (result, doc) => {
        const { loudnessTarget: target } = doc.master ?? NEVER_MASTERED;
        setLast({ result, target, covered: covered(doc) });
      });
    },
  };
}

/**
 * Whether the last check is of another song than this one. The core says so (`mix_check_id`), once
 * a drag has come to rest; until then any change that could count does.
 */
export function useChangedSince(
  last: MixCheck["last"],
  doc: ProjectDocument | null,
): boolean {
  const key = last && doc && covered(doc);
  const renderId = last?.result.renderId;
  const [answer, setAnswer] = useState<{ key: string; id: string } | null>(
    null,
  );
  useEffect(() => {
    if (key === null) return;
    let stale = false;
    const timer = setTimeout(() => {
      invoke<string>("mix_check_id", { doc })
        .then((id) => {
          if (!stale) setAnswer({ key, id });
        })
        .catch((err: unknown) => {
          console.warn("The check could not be compared with the song:", err);
        });
    }, REST_MS);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
    // `key` names what the id covers; the document is only what is sent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, renderId]);
  if (!last || key === null) return false;
  return answer?.key === key ? answer.id !== renderId : key !== last.covered;
}
