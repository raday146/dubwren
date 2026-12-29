/**
 * A core job over the project as it is saved (SPEC Appendix A.1): Auto-Match, the Mix check and an
 * export. The store is flushed first, so the job reads what the screen shows.
 */

import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";

import type { ProjectDocument } from "../../../contracts/src/project";
import type { DocumentStore } from "../documentStore";
import { CANCELLED, JobFilter, onJob } from "../jobFilter";

export interface BusError {
  message: string;
  code?: string;
  details?: string | null;
}

export type BusJobState =
  | { kind: "idle" }
  | { kind: "running"; phase: string; pct: number; projectId?: string }
  | { kind: "failed"; error: BusError };

export interface BusJob<T> {
  state: BusJobState;
  /** `done` gets the result and the document as it was when the job was asked for. */
  start: (
    args: Record<string, unknown>,
    done: (result: T, started: ProjectDocument) => void,
  ) => void;
  fail: (message: string) => void;
  /**
   * Ends the job, or keeps it from starting, if the core can stop it (`job_cancel`, A.1). True when
   * a job was told to stop: its last event is still to come.
   */
  cancel: () => boolean;
}

const IDLE: BusJobState = { kind: "idle" };

function stop(jobId: string): void {
  invoke("job_cancel", { jobId }).catch((err: unknown) => {
    console.warn("The job could not be cancelled:", err);
  });
}

// ponytail: a job outlives the component that uses this, but its result does not. Where that
// matters the hook belongs to `Project`, as for the check of Master and an export.
export function useBusJob<T>(
  command: string,
  projectId: string,
  store: DocumentStore,
): BusJob<T> {
  const [state, setState] = useState<BusJobState>(IDLE);
  const [filter] = useState(() => new JobFilter());
  const finish = useRef<(result: T) => void>(() => undefined);
  /** The latest start; a cancel takes it away, also before the core has said which job it is. */
  const asked = useRef<object | null>(null);

  useEffect(
    () =>
      onJob<T>(filter, {
        progress: ({ phase, pct, projectId: at }) => {
          setState({ kind: "running", phase, pct, projectId: at });
        },
        done: (result) => {
          setState(IDLE);
          finish.current(result);
        },
        error: ({ code, message, details }) => {
          setState(
            code === CANCELLED
              ? IDLE
              : { kind: "failed", error: { code, message, details } },
          );
        },
      }),
    [filter],
  );

  const fail = (message: string): void => {
    setState({ kind: "failed", error: { message } });
  };

  const start = (
    args: Record<string, unknown>,
    done: (result: T, started: ProjectDocument) => void,
  ): void => {
    setState({ kind: "running", phase: "", pct: 0 });
    const ask = {};
    asked.current = ask;
    void (async () => {
      try {
        await store.flush();
        const { doc, error } = store.snapshot();
        // The job would read the project as it was before the edits that were not saved.
        if (error !== null || !doc) throw new Error(error ?? "No project.");
        if (asked.current !== ask) return;
        finish.current = (result) => {
          done(result, doc);
        };
        filter.begin();
        const reply = await invoke<{ jobId: string }>(command, {
          projectId,
          ...args,
        });
        filter.bind(reply.jobId);
        if (asked.current !== ask) stop(reply.jobId);
      } catch (err) {
        filter.abandon();
        fail(err instanceof Error ? err.message : String(err));
      }
    })();
  };

  const cancel = useCallback((): boolean => {
    asked.current = null;
    if (filter.id !== null) stop(filter.id);
    setState((now) => (now.kind === "running" ? IDLE : now));
    return filter.id !== null;
  }, [filter]);

  return { state, start, fail, cancel };
}
