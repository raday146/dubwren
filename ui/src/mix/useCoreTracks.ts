/** The rows of the prep run behind a document's stem tracks, and the document kept up with the core. */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useState } from "react";

import type { PrepTrack } from "../prep/types";

/** Events after which the core has written the document (a prep run's stages and its end). */
const CORE_WROTE = ["job://stems", "job://done", "job://error"];

export function useCoreTracks(
  projectId: string,
  /** Goes up whenever something outside the screen had the core write the document. */
  coreWrites: number,
  reload: () => void,
): {
  rows: PrepTrack[] | null;
  rowsError: string | null;
  retryRows: () => void;
} {
  // The core writes a new tempo and a prep run into the document. Reading it again drops the
  // history, so `⌘Z` can never bring back what the core has overtaken.
  const [jobs, setJobs] = useState(0);
  const written = coreWrites + jobs;
  useEffect(() => {
    const stops = CORE_WROTE.map((name) =>
      listen(name, () => {
        setJobs((n) => n + 1);
      }).catch(() => () => undefined),
    );
    return () => {
      stops.forEach((stop) => void stop.then((off) => off()));
    };
  }, []);
  useEffect(() => {
    if (written > 0) reload();
  }, [written, reload]);

  const [rows, setRows] = useState<PrepTrack[] | null>(null);
  const [rowsError, setRowsError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    invoke<PrepTrack[] | null>("prep_tracks", { projectId })
      .then((next) => {
        if (cancelled) return;
        setRows(next ?? []);
        setRowsError(null);
      })
      .catch((err: unknown) => {
        if (!cancelled) setRowsError(String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, written, attempt]);
  const retryRows = useCallback(() => {
    setAttempt((n) => n + 1);
  }, []);
  return { rows, rowsError, retryRows };
}
