import { listen } from "@tauri-apps/api/event";

/** The `job://error` code of a job the user cancelled. */
export const CANCELLED = "E_JOB_CANCELLED";

/**
 * Which `job://*` events belong to the job a screen started. The core starts the job before the
 * command replies with its id, and another job may be running, so events are held until the id
 * is known and only this job's are then handled.
 */
export class JobFilter {
  /** The started job's id; `null` before the reply and when nothing was started. */
  id: string | null = null;
  private held: { id: string; handle: () => void }[] | null = null;

  /** A command that starts a job is about to be sent. */
  begin(): void {
    this.id = null;
    this.held = [];
  }

  /** The command replied: handles what arrived for this job, drops the rest. */
  bind(id: string): void {
    const held = this.held ?? [];
    this.id = id;
    this.held = null;
    held.filter((event) => event.id === id).forEach((event) => event.handle());
  }

  /** The command failed: there is no job, so no event is ours. */
  abandon(): void {
    this.held = null;
  }

  take(id: string, handle: () => void): void {
    if (this.held) this.held.push({ id, handle });
    else if (id === this.id) handle();
  }
}

export interface JobProgress {
  phase: string;
  pct: number;
  /** The song it is at, from a job over several. */
  projectId?: string;
}

export interface JobError {
  code: string;
  message: string;
  details?: string | null;
}

/** Hears the `job://*` events of the job `filter` follows; returns what stops it. */
export function onJob<Result>(
  filter: JobFilter,
  on: {
    progress: (progress: JobProgress) => void;
    done: (result: Result) => void;
    error: (error: JobError) => void;
  },
): () => void {
  let disposed = false;
  const stops: (() => void)[] = [];
  const subscribe = <Payload>(
    name: string,
    handle: (payload: Payload) => void,
  ): void => {
    listen<Payload & { jobId: string }>(name, ({ payload }) => {
      filter.take(payload.jobId, () => {
        handle(payload);
      });
    })
      .then((stop) => {
        if (disposed) stop();
        else stops.push(stop);
      })
      .catch(() => undefined);
  };
  subscribe<JobProgress>("job://progress", on.progress);
  subscribe<{ result: Result }>("job://done", ({ result }) => {
    on.done(result);
  });
  subscribe<JobError>("job://error", on.error);
  return () => {
    disposed = true;
    stops.forEach((stop) => {
      stop();
    });
  };
}
