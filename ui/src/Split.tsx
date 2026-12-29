import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useRef, useState } from "react";

import type { DocumentStore } from "./documentStore";
import ErrorNotice from "./ErrorNotice";
import ExportStems from "./export/ExportStems";
import { useSplitLoop } from "./loop/useSplitLoop";
import { CANCELLED, JobFilter } from "./jobFilter";
import { mixLoss, type MixLoss } from "./prep/mixLoss";
import PrepPanel, { type PrepRunRequest } from "./prep/PrepPanel";
import type { BufferCache } from "./mix/bufferCache";
import PrepTracks from "./prep/PrepTracks";
import SwitchDialog from "./prep/SwitchDialog";
import { RANK } from "./primary";
import type {
  Advanced,
  AppliedPrep,
  PrepPreset,
  PrepTrack,
} from "./prep/types";
import ProgressBar from "./ProgressBar";
import { presetName, presetIdName } from "./words";

interface ProgressEvent {
  jobId: string;
  phase: string;
  pct: number;
  etaSec?: number | null;
}

interface DoneEvent {
  jobId: string;
  result: { cached: boolean; tracks?: PrepTrack[]; linkedGainDb?: number };
}

interface StemsEvent {
  jobId: string;
  stage: "separation" | "derive" | "prep";
  tracks: PrepTrack[];
}

interface ErrorEvent {
  jobId: string;
  code: string;
  message: string;
  retryable: boolean;
  details?: string | null;
}

type Status =
  | { kind: "idle" }
  | { kind: "running"; phase: string; pct: number; etaSec?: number | null }
  | { kind: "done"; cached: boolean }
  | { kind: "error"; error: ErrorEvent; run: PrepRunRequest };

const OOM = "E_SEP_OOM";

const IMPORT_AGAIN = "Go back to the Library and import the track again.";

/** The next step for errors that running again cannot fix. */
const NEXT_STEP: Record<string, string> = {
  E_SEP_DECODE: IMPORT_AGAIN,
  E_SEP_NO_SOURCE: IMPORT_AGAIN,
};

/** The project's id is its folder name under ~/Music/Dubwren/Projects. */
export function projectIdOf(projectDir: string): string {
  return projectDir.replace(/\/+$/, "").split("/").pop() ?? "";
}

/** "Retry with lower memory use": `--segment 7` first, then the CPU (SPEC §4.3). */
export function nextLowerMemory(last: Advanced | undefined): Advanced | null {
  if (last?.segment === undefined) return { ...last, segment: 7 };
  if (last.device !== "cpu") return { ...last, segment: 7, device: "cpu" };
  return null;
}

const PHASES: Record<string, string> = {
  planning: "Planning…",
  queued: "Waiting for another separation to finish…",
  separating: "Separating…",
  verifying: "Checking the stems…",
  cached: "Already separated.",
  deriving: "Deriving…",
  prepping: "Preparing…",
};

export default function Split({
  projectDir,
  active = true,
  variants,
  onBusy,
  onContinue,
  store,
  audio,
  children,
}: {
  projectDir: string;
  /** What stands in the rows' place while there are none: the source's waveform. */
  children?: React.ReactNode;
  /** The project's document, for New drums and what a switch would reset. */
  store?: DocumentStore;
  /** The project's decoded audio, shared with Mix. */
  audio?: BufferCache;
  /** Whether the screen is showing; leaving it stops the stems. */
  active?: boolean;
  /** Raw/Prep choices made on the Mix screen, by track id. */
  variants?: Record<string, PrepTrack["variant"]>;
  /** Told whether this screen has a job running, or an export result not yet seen. */
  onBusy?: (busy: boolean) => void;
  /** Goes on to Mix. */
  onContinue?: () => void;
}): React.JSX.Element {
  const projectId = projectIdOf(projectDir);
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const [tracks, setTracks] = useState<PrepTrack[] | null>(null);
  /** Whether the core has said if there are stems, so that nothing else flashes up first. */
  const [asked, setAsked] = useState(false);
  const [linkedGainDb, setLinkedGainDb] = useState<number | null>(null);
  const [applied, setApplied] = useState<AppliedPrep | null>(null);
  // The core records what made the stems only when a run succeeds: until then, and after a
  // cancelled or failed run, its record is of the run before.
  const [unrecorded, setUnrecorded] = useState(false);
  const [presets, setPresets] = useState<PrepPreset[]>([]);
  // A new run starts its rows afresh (variant choices, mutes).
  const [runNo, setRunNo] = useState(0);
  const [job] = useState(() => new JobFilter());
  /** What was last asked of `prep_run`, so that it can be asked again. */
  const lastRun = useRef<PrepRunRequest | null>(null);

  const loop = useSplitLoop(projectId, store, tracks);
  const running = status.kind === "running";
  const [exportHeld, setExportHeld] = useState(false);
  const busy = running || exportHeld;
  useEffect(() => {
    onBusy?.(busy);
  }, [busy, onBusy]);

  useEffect(() => {
    let disposed = false;
    const stops: (() => void)[] = [];
    // Only a run this screen started is ours (an export dialog has jobs of its own).
    const subscribe = <T extends { jobId: string }>(
      name: string,
      handle: (payload: T) => void,
    ): void => {
      listen<T>(name, (event) => {
        job.take(event.payload.jobId, () => {
          handle(event.payload);
        });
      })
        .then((stop) => {
          if (disposed) stop();
          else stops.push(stop);
        })
        .catch(() => undefined);
    };
    subscribe<ProgressEvent>("job://progress", (p) => {
      setStatus({
        kind: "running",
        phase: p.phase,
        pct: p.pct,
        etaSec: p.etaSec,
      });
    });
    subscribe<StemsEvent>("job://stems", (e) => {
      setTracks(e.tracks);
    });
    subscribe<DoneEvent>("job://done", (d) => {
      if (d.result.tracks) setTracks(d.result.tracks);
      setLinkedGainDb(d.result.linkedGainDb ?? null);
      setUnrecorded(false);
      setStatus({ kind: "done", cached: d.result.cached });
      // The run wrote the guide and the stems into the document.
      void store?.load();
    });
    subscribe<ErrorEvent>("job://error", (e) => {
      const run = lastRun.current;
      setStatus(
        e.code === CANCELLED || !run
          ? { kind: "idle" }
          : { kind: "error", error: e, run },
      );
    });
    return () => {
      disposed = true;
      stops.forEach((stop) => {
        stop();
      });
    };
  }, [job, store]);

  // Reopening a project shows what its last run made.
  useEffect(() => {
    let cancelled = false;
    invoke<PrepTrack[] | null>("prep_tracks", { projectId })
      .then((rows) => {
        if (!cancelled && Array.isArray(rows)) {
          setTracks((current) => current ?? rows);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setAsked(true);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  // What made the stems, asked again whenever they change.
  useEffect(() => {
    if (!tracks || unrecorded) return;
    let cancelled = false;
    invoke<AppliedPrep | null>("prep_applied", { projectId })
      .then((next) => {
        if (!cancelled) setApplied(next ?? null);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [projectId, tracks, unrecorded]);
  const made = tracks?.length && !unrecorded ? applied : null;
  const used = presets.find((p) => p.id === made?.presetId);

  const start = useCallback(
    (run: PrepRunRequest) => {
      lastRun.current = run;
      job.begin();
      setTracks(null);
      setApplied(null);
      setUnrecorded(true);
      setLinkedGainDb(null);
      setRunNo((n) => n + 1);
      setStatus({ kind: "running", phase: "planning", pct: 0 });
      invoke<{ jobId: string }>("prep_run", { projectId, ...run })
        .then((reply) => {
          job.bind(reply.jobId);
        })
        .catch((err: unknown) => {
          job.abandon();
          setStatus({
            kind: "error",
            error: {
              jobId: "",
              code: "E_SEP_START",
              message: String(err),
              retryable: true,
            },
            run,
          });
        });
    },
    [projectId, job],
  );

  const mainButton = useRef<HTMLButtonElement>(null);
  const [asking, setAsking] = useState<{
    name: string;
    again: boolean;
    loss: MixLoss;
    run: PrepRunRequest;
    /** Where the focus goes back to. */
    opener: HTMLElement | null;
  } | null>(null);
  /** The mix is being read: a second click must not ask, or run, twice. */
  const reading = useRef(false);
  /** Every run goes through here, retries too: it asks first if part of the mix would be lost. */
  const request = (run: PrepRunRequest): void => {
    const preset = presets.find((p) => p.id === run.presetId);
    if (!store || !preset) {
      start(run);
      return;
    }
    if (reading.current) return;
    reading.current = true;
    // WebKit does not focus a clicked button: then the focus goes to the main one.
    const focused = document.activeElement;
    const opener =
      focused instanceof HTMLButtonElement ? focused : mainButton.current;
    store
      .current()
      .then((doc) => {
        const loss = mixLoss(doc, preset);
        if (loss.rows.length + loss.toPrep.length === 0) start(run);
        else {
          const again = doc.prep?.presetId === preset.id;
          setAsking({ name: presetName(preset), again, loss, run, opener });
        }
      })
      .catch((err: unknown) => {
        setStatus({
          kind: "error",
          error: {
            jobId: "",
            code: "E_MIX_READ",
            message: `Could not check what this would change in the mix: ${String(err)}`,
            retryable: true,
          },
          run,
        });
      })
      .finally(() => {
        reading.current = false;
      });
  };

  const cancel = (): void => {
    if (job.id !== null) {
      void invoke("job_cancel", { jobId: job.id });
    }
  };

  return (
    <section aria-label="Split into stems">
      <PrepPanel
        projectId={projectId}
        busy={running}
        made={made}
        onPresets={setPresets}
        onRun={request}
        onContinue={onContinue}
        mainButton={mainButton}
        actions={
          // Always mounted: a new run must not drop an export's progress or result.
          <ExportStems
            projectId={projectId}
            tracks={tracks ?? []}
            presetId={made?.presetId ?? null}
            presetTitle={
              made
                ? `${used ? presetName(used) : presetIdName(made.presetId)} ${made.presetVersion}`
                : undefined
            }
            linkedGainDb={linkedGainDb}
            onHeld={setExportHeld}
          />
        }
      >
        {/* Changes of phase and the outcome, never each percent. */}
        <p aria-live="polite" data-testid="job-announcer">
          {status.kind === "running" && (PHASES[status.phase] ?? status.phase)}
          {status.kind === "done" &&
            `Stems ready${status.cached ? " (already prepared)" : ""}.`}
        </p>
        {status.kind === "running" && (
          <>
            <ProgressBar
              label="Prep progress"
              pct={status.pct}
              etaSec={status.etaSec}
            />
            <button type="button" onClick={cancel}>
              Cancel
            </button>
          </>
        )}
        {status.kind === "error" && (
          <JobError
            projectId={projectId}
            error={status.error}
            run={status.run}
            onRun={request}
            onDismiss={() => {
              setStatus({ kind: "idle" });
            }}
          />
        )}
        {tracks && tracks.length > 0 ? (
          <PrepTracks
            key={runNo}
            projectId={projectId}
            tracks={tracks}
            active={active}
            variants={variants}
            loop={loop}
            audio={audio}
          />
        ) : (
          asked && children
        )}
      </PrepPanel>
      {asking && (
        <SwitchDialog
          name={asking.name}
          again={asking.again}
          loss={asking.loss}
          onCancel={() => {
            setAsking(null);
            asking.opener?.focus();
          }}
          onSwitch={() => {
            setAsking(null);
            start(asking.run);
          }}
        />
      )}
    </section>
  );
}

/** A failed job: what happened and the one thing to do about it. */
function JobError({
  projectId,
  error,
  run,
  onRun,
  onDismiss,
}: {
  projectId: string;
  error: ErrorEvent;
  run: PrepRunRequest;
  onRun: (run: PrepRunRequest) => void;
  onDismiss: () => void;
}): React.JSX.Element {
  const lower = error.code === OOM ? nextLowerMemory(run.advanced) : null;
  const next = error.retryable || lower ? undefined : NEXT_STEP[error.code];
  const action = lower
    ? {
        label: "Retry with lower memory use",
        run: () => {
          onRun({ ...run, advanced: lower });
        },
      }
    : error.retryable
      ? {
          label: "Try again",
          run: () => {
            onRun(run);
          },
        }
      : { label: "Dismiss", run: onDismiss };
  return (
    <ErrorNotice
      rank={RANK.jobError}
      message={next ? `${error.message} ${next}` : error.message}
      action={action}
      report={{ projectId, run, error }}
      details={error.details}
    />
  );
}
