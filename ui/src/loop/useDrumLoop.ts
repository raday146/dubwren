/**
 * The Drum Loop slot's commands (SPEC §4.8.14, Appendix A.1). Each one changes `project.json` in
 * one write; the document store takes that write as one undo step. Load and align are jobs, so
 * the slot is `loading` or `aligning` until the core says they are done.
 */

import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import type { DocumentStore } from "../documentStore";
import { CANCELLED, JobFilter, onJob, type JobProgress } from "../jobFilter";
import { clampNudge, findLoop, placementOf, type Job } from "./drumLoop";

/**
 * What a load says that the document does not keep (`drum_loop_load`'s result): the loop's tempo
 * is `drumLoop.loopBpm`, so it survives a reopen; the warnings are for this load only.
 */
export interface LoopInfo {
  warnings: string[];
}

export interface LoopError {
  code: string;
  message: string;
  details?: string | null;
  /** The one thing to do about it. */
  action: { label: string; run: () => void };
}

/** The core's own answer to a tempo more than 1 % off (`hybrid.checkLoop`). */
export const TEMPO_BLOCKED = "E_LOOP_TEMPO";
/** The UI's own codes, for what fails before or around a core job. */
const WRITE_FAILED = "E_LOOP_FAILED";
const START_FAILED = "E_LOOP_START";
const DIALOG_FAILED = "E_LOOP_DIALOG";
const WRONG_FILE = "E_LOOP_FILE";

/**
 * One command the core answers by writing `project.json`: the store's pending edits go first, and
 * the write it is about to see is called off if the command fails.
 */
export async function coreWrite<T>(
  store: DocumentStore,
  command: () => Promise<T>,
): Promise<T> {
  await store.flush();
  store.expectCoreWrite();
  try {
    return await command();
  } catch (err) {
    store.cancelCoreWrite();
    throw err;
  }
}

/**
 * Where the loop was when an "Auto-align" was not sure (`placementOf`). The document does not say
 * it of a loop the user has placed; kept per open project, so that Split and Mix agree.
 */
const uncertainRuns = new WeakMap<DocumentStore, string | null>();

const WAV_OR_AIFF = {
  filters: [{ name: "WAV or AIFF", extensions: ["wav", "aif", "aiff"] }],
};

export interface DrumLoopCommands {
  job: Job;
  progress: JobProgress | null;
  error: LoopError | null;
  info: LoopInfo | null;
  /** A command is on its way to the document: a job, a write, or the choice of a file to load. */
  busy: boolean;
  /** Why the commands wait, for the user; `null` when they do not. */
  blocked: string | null;
  /** The placement that the last "Auto-align" was not sure of (`slotState`). */
  uncertainAt: string | null;
  /** The nudge the user asked for, until the document shows it. */
  pendingNudge: number | null;
  /** Asks for a file, then loads it. */
  load: () => void;
  /** Loads a file that was dropped. */
  loadFile: (path: string) => void;
  align: (lagSec?: number) => void;
  nudge: (ms: number) => void;
  clear: () => void;
}

export function useDrumLoop(
  projectId: string,
  store: DocumentStore,
  /** Set while something else needs the document's file to itself (an Auto-Match run). */
  blocked: string | null = null,
): DrumLoopCommands {
  const [job, setJob] = useState<Job>(null);
  const [progress, setProgress] = useState<JobProgress | null>(null);
  const [error, setError] = useState<LoopError | null>(null);
  const [info, setInfo] = useState<LoopInfo | null>(null);
  // Read anew on every render: the other screen's run may have set it.
  const uncertainAt = useSyncExternalStore(
    store.subscribe,
    () => uncertainRuns.get(store) ?? null,
  );
  /** The nudge asked for and not yet read back, and which ask it was. */
  const [pending, setPending] = useState<{ ms: number; seq: number } | null>(
    null,
  );
  /** How many writes and file dialogs are open. */
  const [underWay, setUnderWay] = useState(0);
  const during = useCallback((work: Promise<unknown>): void => {
    setUnderWay((n) => n + 1);
    void work.finally(() => {
      setUnderWay((n) => n - 1);
    });
  }, []);
  const asks = useRef(0);
  const [filter] = useState(() => new JobFilter());
  const kind = useRef<"loading" | "aligning">("loading");
  // Commands that write the document go one after another, so each reads what the last wrote.
  const queue = useRef<Promise<void>>(Promise.resolve());

  /** One command that writes the document, and the document read again after it. */
  const write = useCallback(
    (what: string, command: () => Promise<unknown>, seq?: number) => {
      queue.current = queue.current.then(async () => {
        try {
          await coreWrite(store, async () => {
            await command();
            await store.load();
          });
          // The document shows it now, unless another nudge has been asked for since.
          setPending((now) => (now?.seq === seq ? null : now));
        } catch (err) {
          setPending(null);
          setError({
            code: WRITE_FAILED,
            message: `${what}: ${String(err)}`,
            action: { label: "Dismiss", run: () => setError(null) },
          });
        }
      });
      during(queue.current);
    },
    [store, during],
  );

  const start = useCallback(
    (
      running: "loading" | "aligning",
      command: string,
      args: Record<string, unknown>,
      retry: () => void,
    ) => {
      setError(null);
      setProgress(null);
      setJob(running);
      kind.current = running;
      filter.begin();
      void (async () => {
        try {
          const reply = await coreWrite(store, () =>
            invoke<{ jobId: string }>(command, { projectId, ...args }),
          );
          filter.bind(reply.jobId);
        } catch (err) {
          filter.abandon();
          setJob(null);
          setError({
            code: START_FAILED,
            message: String(err),
            action: { label: "Try again", run: retry },
          });
        }
      })();
    },
    [projectId, store, filter],
  );

  const load = useCallback(() => {
    const ask = (): void => {
      during(
        open(WAV_OR_AIFF)
          .then((path) => {
            if (typeof path !== "string") return;
            start("loading", "drum_loop_load", { path }, ask);
          })
          .catch((err: unknown) => {
            setError({
              code: DIALOG_FAILED,
              message: `The file dialog failed: ${String(err)}`,
              action: { label: "Try again", run: ask },
            });
          }),
      );
    };
    ask();
  }, [start, during]);

  const loadFile = useCallback(
    (path: string) => {
      // The dialog's own filter, which a drop does not go through.
      if (/\.(wav|aiff?)$/i.test(path)) {
        start("loading", "drum_loop_load", { path }, load);
        return;
      }
      setError({
        code: WRONG_FILE,
        message: "New drums takes a WAV or AIFF file.",
        action: { label: "Choose a file", run: load },
      });
    },
    [start, load],
  );

  const align = useCallback(
    (lagSec?: number) => {
      const run = (): void => {
        start(
          "aligning",
          "drum_loop_align",
          lagSec === undefined ? {} : { lagSec },
          run,
        );
      };
      run();
    },
    [start],
  );

  useEffect(
    () =>
      onJob<Partial<LoopInfo> & { applied?: boolean }>(filter, {
        progress: ({ phase, pct }) => {
          setProgress({ phase, pct });
        },
        done: (result) => {
          if (kind.current === "loading") {
            setInfo({ warnings: result.warnings ?? [] });
          }
          // The core has written the document; the slot waits for it so it never shows a stale state.
          void store.load().finally(() => {
            const loop = findLoop(store.snapshot().doc);
            const unsure = result.applied === false && loop;
            uncertainRuns.set(store, unsure ? placementOf(loop) : null);
            setJob(null);
            setProgress(null);
          });
        },
        error: ({ code, message, details }) => {
          store.cancelCoreWrite();
          setJob(null);
          setProgress(null);
          if (code === CANCELLED) return;
          const loading = kind.current === "loading";
          setError({
            code,
            message,
            details,
            action: loading
              ? {
                  label:
                    code === TEMPO_BLOCKED ? "Load another loop…" : "Try again",
                  run: load,
                }
              : { label: "Try again", run: () => align() },
          });
        },
      }),
    [filter, store, load, align],
  );

  const nudge = useCallback(
    (ms: number) => {
      const target = clampNudge(ms);
      const seq = ++asks.current;
      setPending({ ms: target, seq });
      write(
        "Could not nudge the loop",
        () => invoke("drum_loop_set_nudge", { projectId, ms: target }),
        seq,
      );
    },
    [projectId, write],
  );

  const clear = useCallback(() => {
    setError(null);
    setInfo(null);
    write("Could not remove the loop", () =>
      invoke("drum_loop_clear", { projectId }),
    );
  }, [projectId, write]);

  return {
    job,
    progress,
    error,
    info,
    busy: job !== null || underWay > 0,
    blocked,
    uncertainAt,
    pendingNudge: pending?.ms ?? null,
    load,
    loadFile,
    align,
    nudge,
    clear,
  };
}
