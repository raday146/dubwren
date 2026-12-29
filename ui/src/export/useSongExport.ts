/**
 * An export (SPEC §4.7.5): what is asked for, the job, and what it wrote. The song keeps this, not
 * the Export screen: the job goes on, and its result stays, while another screen shows.
 */

import { useState } from "react";

import type { DocumentStore } from "../documentStore";
import { useBusJob, type BusJobState } from "../mix/useBusJob";

export type FileKind = "master" | "mp3" | "mix" | "stems";

/** What `export_songs` answers with (Appendix A.1). */
export interface Outcome {
  /** Every song that was exported or failed, in order. */
  songs: {
    projectId: string;
    files: {
      kind: FileKind;
      name: string;
      path: string;
      lufsI: number | null;
      truePeakDbtp: number | null;
    }[];
    error: { code: string; message: string } | null;
  }[];
  cancelled: boolean;
}

/** The phase after a cancel, until the outcome arrives. */
export const STOPPING = "stopping";

export interface Choice {
  files: FileKind[];
  sampleRate: 44100 | 48000;
  /** `null`: each song's own exports folder. */
  folder: string | null;
  /** The ids of the other songs to export. */
  more: string[];
}

export interface SongExport {
  choice: Choice;
  choose: (change: Partial<Choice>) => void;
  state: BusJobState;
  /** The ids of the songs that the last export was asked for. */
  asked: string[];
  outcome: Outcome | null;
  start: (projectIds: string[]) => void;
  cancel: () => void;
  /** Back to the choices: the outcome has been seen. */
  dismiss: () => void;
}

export function useSongExport(
  projectId: string,
  store: DocumentStore,
): SongExport {
  const job = useBusJob<Outcome>("export_songs", projectId, store);
  const [choice, setChoice] = useState<Choice>({
    files: ["master"],
    sampleRate: 44100,
    folder: null,
    more: [],
  });
  const [asked, setAsked] = useState<string[]>([]);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  /** Cancelled, and the engine has not let go yet: nothing else may start until it says so. */
  const [stopping, setStopping] = useState(false);
  return {
    choice,
    choose: (change) => {
      setChoice((now) => ({ ...now, ...change }));
    },
    state:
      stopping && job.state.kind !== "failed"
        ? { kind: "running", phase: STOPPING, pct: 0 }
        : job.state,
    asked,
    outcome,
    start: (projectIds) => {
      const { sampleRate, folder } = choice;
      // The MP3 is made of the finished song, and goes with it.
      const files = choice.files.filter(
        (kind) => kind !== "mp3" || choice.files.includes("master"),
      );
      setOutcome(null);
      setStopping(false);
      setAsked(projectIds);
      job.start(
        { projectIds, settings: { files, sampleRate, folder } },
        (result) => {
          setStopping(false);
          setOutcome(result);
        },
      );
    },
    // The songs before the one it is at are whole: they still arrive as an outcome.
    cancel: () => {
      setStopping(job.cancel());
    },
    dismiss: () => {
      setOutcome(null);
    },
  };
}
