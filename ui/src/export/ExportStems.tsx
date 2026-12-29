import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef, useState } from "react";

import ErrorNotice from "../ErrorNotice";
import { formatRate } from "../format";
import { CANCELLED, JobFilter } from "../jobFilter";
import { PrimaryScope, RANK, usePrimary } from "../primary";
import type { PrepTrack } from "../prep/types";
import ProgressBar from "../ProgressBar";
import { trackName } from "../words";
import { DEFAULT_TEMPLATE, previewName, templateProblem } from "./naming";

/** `StemExportSettings` (SPEC §4.8.9, Appendix A.1); the engine validates it. */
export interface StemExportSettings {
  outputs: string[];
  includeRaw: boolean;
  format: "pcm24" | "float32";
  sampleRate: "source" | 44100 | 48000;
  template: string;
}

interface ExportResult {
  files: string[];
  manifest: string;
  dir: string;
}

type Status =
  | { kind: "idle" }
  | { kind: "running"; pct: number }
  | { kind: "done"; result: ExportResult }
  | { kind: "error"; message: string };

interface JobEvent<T> {
  jobId: string;
  kind?: string;
  pct?: number;
  code?: string;
  message?: string;
  result?: T;
}

/** What Tab stops at inside the dialog. */
const FOCUSABLE = "button:not(:disabled), input:not(:disabled)";

/** Wraps Tab at the dialog's ends, so it never leaves. */
function keepTabInside(event: React.KeyboardEvent<HTMLElement>): void {
  if (event.key !== "Tab") return;
  const items = [
    ...event.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE),
  ];
  const [from, to] = event.shiftKey
    ? [items[0], items.at(-1)]
    : [items.at(-1), items[0]];
  const inside = items.some((item) => item === document.activeElement);
  if (inside && document.activeElement !== from) return;
  event.preventDefault();
  to?.focus();
}

interface Export {
  status: Status;
  /** What the export being shown was started with. */
  sent: StemExportSettings | null;
  cancelling: boolean;
  start: (settings: StemExportSettings) => void;
  cancel: () => void;
  /** The dialog was closed: a finished export has been seen, a running one goes on. */
  dismiss: () => void;
}

/** Runs the export and follows its job events. Outlives the dialog. */
function useExport(projectId: string): Export {
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const [sent, setSent] = useState<StemExportSettings | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [job] = useState(() => new JobFilter());

  useEffect(() => {
    let disposed = false;
    const stops: (() => void)[] = [];
    const subscribe = <T,>(
      name: string,
      handle: (event: JobEvent<T>) => void,
    ): void => {
      listen<JobEvent<T>>(name, (e) => {
        job.take(e.payload.jobId, () => {
          handle(e.payload);
        });
      })
        .then((stop) => {
          if (disposed) stop();
          else stops.push(stop);
        })
        .catch(() => undefined);
    };
    subscribe("job://progress", (e) => {
      if (e.kind === "export") setStatus({ kind: "running", pct: e.pct ?? 0 });
    });
    subscribe<ExportResult>("job://done", (e) => {
      if (e.result) setStatus({ kind: "done", result: e.result });
    });
    subscribe("job://error", (e) => {
      setStatus(
        e.code === CANCELLED
          ? { kind: "idle" }
          : { kind: "error", message: e.message ?? "The export failed." },
      );
    });
    return () => {
      disposed = true;
      stops.forEach((stop) => {
        stop();
      });
    };
  }, [job]);

  const start = (settings: StemExportSettings): void => {
    job.begin();
    setSent(settings);
    setCancelling(false);
    setStatus({ kind: "running", pct: 0 });
    invoke<{ jobId: string }>("export_stems", { projectId, settings })
      .then((reply) => {
        job.bind(reply.jobId);
      })
      .catch((err: unknown) => {
        job.abandon();
        setStatus({ kind: "error", message: String(err) });
      });
  };
  const cancel = (): void => {
    if (job.id === null) return;
    setCancelling(true);
    void invoke("job_cancel", { jobId: job.id });
  };
  const dismiss = (): void => {
    if (status.kind === "running") return;
    setStatus({ kind: "idle" });
    setSent(null);
  };
  return { status, sent, cancelling, start, cancel, dismiss };
}

/**
 * The line under the button, so an export is seen without opening its dialog. Only the outcome
 * is announced, never each percent.
 */
function ExportNotice({
  projectId,
  exporting: { status, sent, start },
}: {
  projectId: string;
  exporting: Export;
}): React.JSX.Element | null {
  switch (status.kind) {
    case "idle":
      return null;
    case "running":
      return <p>Exporting… {status.pct}%</p>;
    case "done":
      return <p role="status">Export finished.</p>;
    case "error":
      return (
        <ErrorNotice
          message={`Export failed: ${status.message}`}
          action={{
            label: "Try again",
            run: () => {
              if (sent) start(sent);
            },
          }}
          report={{ projectId, settings: sent, error: status.message }}
        />
      );
  }
}

function Choice<V extends string | number>({
  name,
  value,
  current,
  label,
  onPick,
}: {
  name: string;
  value: V;
  current: V;
  label: string;
  onPick: (value: V) => void;
}): React.JSX.Element {
  return (
    <label>
      <input
        type="radio"
        name={name}
        checked={current === value}
        onChange={() => {
          onPick(value);
        }}
      />{" "}
      {label}
    </label>
  );
}

function Dialog({
  projectId,
  tracks,
  presetId,
  presetTitle = presetId,
  linkedGainDb,
  exporting,
  onClose,
}: {
  projectId: string;
  tracks: PrepTrack[];
  presetId: string | null;
  presetTitle?: string | null;
  linkedGainDb: number | null;
  exporting: Export;
  onClose: () => void;
}): React.JSX.Element {
  const exportable = tracks.filter((t) => t.prepped !== null);
  const { status, sent, cancelling, start, cancel } = exporting;
  // Reopened on an export, the form shows what that export was started with.
  // `null` is the defaults, which follow the stems: a new run has none yet.
  const [picked, setPicked] = useState<string[] | null>(sent?.outputs ?? null);
  const [includeRaw, setIncludeRaw] = useState(sent?.includeRaw ?? false);
  const [format, setFormat] = useState<StemExportSettings["format"]>(
    sent?.format ?? "pcm24",
  );
  const [sampleRate, setSampleRate] = useState<
    StemExportSettings["sampleRate"]
  >(sent?.sampleRate ?? "source");
  const [template, setTemplate] = useState(sent?.template ?? DEFAULT_TEMPLATE);
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  // The dialog is a screen of its own: a failed export's "Try again" comes before "Export".
  const primary = usePrimary(RANK.export);

  // `showModal` makes the page behind inert.
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (!node.open) node.showModal();
    node.querySelector<HTMLElement>(FOCUSABLE)?.focus();
  }, []);

  // Ticks that name none of these stems are of another preset's: back to the defaults.
  const stale =
    picked !== null &&
    picked.length > 0 &&
    !exportable.some((t) => picked.includes(t.id));
  const chosen = exportable
    .filter((t) =>
      picked === null || stale ? t.role === "main" : picked.includes(t.id),
    )
    .map((t) => t.id);
  const problem = templateProblem(template);
  const nothing = chosen.length === 0 && !includeRaw;
  const running = status.kind === "running";
  const first = exportable.find((t) => chosen.includes(t.id));
  const stemToken = first
    ? first.role === "main"
      ? first.name
      : `${first.name}-${first.role}`
    : "stem";
  const sourceRate = tracks[0]?.raw.sampleRate ?? 44_100;

  const toggle = (id: string): void => {
    setPicked(
      chosen.includes(id) ? chosen.filter((c) => c !== id) : [...chosen, id],
    );
  };

  return (
    // The explicit role is what the theme and the Space key's handler look for.
    <dialog
      ref={dialog}
      role="dialog"
      aria-modal="true"
      aria-label="Export stems"
      onKeyDown={keepTabInside}
      onCancel={(event) => {
        // Esc: closed by React, like the button.
        event.preventDefault();
        onClose();
      }}
      // Some webviews close on a second Esc without sending `cancel`.
      onClose={onClose}
    >
      <h3 ref={heading} tabIndex={-1}>
        Export stems{presetTitle ? ` — ${presetTitle}` : ""}
      </h3>
      <fieldset disabled={running}>
        <legend>Outputs</legend>
        {exportable.map((t) => (
          <label key={t.id}>
            <input
              type="checkbox"
              checked={chosen.includes(t.id)}
              onChange={() => {
                toggle(t.id);
              }}
            />{" "}
            {trackName(t.id)} ({t.role})
          </label>
        ))}
        <label>
          <input
            type="checkbox"
            checked={includeRaw}
            onChange={(e) => {
              setIncludeRaw(e.target.checked);
            }}
          />{" "}
          Include raw stems
        </label>
      </fieldset>
      <fieldset disabled={running}>
        <legend>Format</legend>
        <Choice
          name="format"
          value="pcm24"
          current={format}
          label="WAV 24-bit"
          onPick={setFormat}
        />
        <Choice
          name="format"
          value="float32"
          current={format}
          label="WAV 32-bit float"
          onPick={setFormat}
        />
      </fieldset>
      <fieldset disabled={running}>
        <legend>Rate</legend>
        <Choice
          name="rate"
          value="source"
          current={sampleRate}
          label={`Source (${formatRate(sourceRate)})`}
          onPick={setSampleRate}
        />
        <Choice
          name="rate"
          value={44100}
          current={sampleRate}
          label="44.1 kHz"
          onPick={setSampleRate}
        />
        <Choice
          name="rate"
          value={48000}
          current={sampleRate}
          label="48 kHz"
          onPick={setSampleRate}
        />
      </fieldset>
      <label>
        Names{" "}
        <input
          type="text"
          value={template}
          disabled={running}
          onChange={(e) => {
            setTemplate(e.target.value);
          }}
        />
      </label>
      {problem ? (
        <p role="alert">{problem}</p>
      ) : (
        <p>
          →{" "}
          {previewName(template, {
            project: projectId,
            stem: stemToken,
            preset: presetId ?? "preset",
          })}
        </p>
      )}
      {linkedGainDb !== null && (
        <p>
          Linked gain applied: {linkedGainDb.toFixed(1)} dB (balance preserved)
        </p>
      )}
      {status.kind === "running" && (
        <ProgressBar label="Export progress" pct={status.pct} />
      )}
      {running && <p>The export keeps running if you close this.</p>}
      {status.kind === "error" && (
        <ErrorNotice
          message={status.message}
          action={{
            label: "Try again",
            run: () => {
              heading.current?.focus();
              if (sent) start(sent);
            },
          }}
          report={{ projectId, settings: sent, error: status.message }}
        />
      )}
      {status.kind === "done" && (
        <p>
          Exported {status.result.files.length} files.{" "}
          <button
            type="button"
            onClick={() => {
              void invoke("export_show_in_finder", {
                projectId,
                dir: status.result.dir,
              });
            }}
          >
            Show in Finder
          </button>
        </p>
      )}
      <button type="button" onClick={onClose}>
        {running || status.kind === "done" ? "Close" : "Cancel"}
      </button>
      {running && (
        <button
          type="button"
          disabled={cancelling}
          onClick={() => {
            heading.current?.focus();
            cancel();
          }}
        >
          {cancelling ? "Cancelling…" : "Cancel export"}
        </button>
      )}
      {!running && status.kind !== "done" && (
        <button
          type="button"
          className={primary ? "primary export" : "export"}
          disabled={nothing || problem !== null}
          onClick={() => {
            // The controls are about to be disabled; the focus stays in the dialog.
            heading.current?.focus();
            start({
              outputs: chosen,
              includeRaw,
              format,
              sampleRate,
              template,
            });
          }}
        >
          Export
        </button>
      )}
    </dialog>
  );
}

/** The "Export stems" button of the Split screen and its dialog (SPEC §4.8.9, §5.3). */
export default function ExportStems({
  projectId,
  tracks,
  presetId,
  presetTitle,
  linkedGainDb,
  onHeld,
}: {
  projectId: string;
  tracks: PrepTrack[];
  /** Told whether there is an export to keep: running, or its result not yet seen. */
  onHeld?: (held: boolean) => void;
  /** The id of the Prep Preset that made the stems: the `{preset}` of the file names. */
  presetId: string | null;
  /** Its name and version, for the dialog's title; the id when it is gone. */
  presetTitle?: string;
  linkedGainDb: number | null;
}): React.JSX.Element | null {
  const [open, setOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const exporting = useExport(projectId);
  const held = exporting.status.kind !== "idle";
  const prepped = tracks.some((t) => t.prepped !== null);
  useEffect(() => {
    onHeld?.(held);
  }, [held, onHeld]);
  // WebKit does not focus a clicked button, so the dialog cannot restore it by itself.
  useEffect(() => {
    if (wasOpen.current && !open) opener.current?.focus();
    wasOpen.current = open;
  }, [open]);
  // An export stays reachable while a new run has no stems yet.
  if (!held && !prepped) return null;
  return (
    <>
      <button
        ref={opener}
        type="button"
        onClick={() => {
          setOpen(true);
        }}
      >
        Export stems
      </button>
      {!open && <ExportNotice projectId={projectId} exporting={exporting} />}
      {open && (
        <PrimaryScope>
          <Dialog
            projectId={projectId}
            tracks={tracks}
            presetId={presetId}
            presetTitle={presetTitle}
            linkedGainDb={linkedGainDb}
            exporting={exporting}
            onClose={() => {
              exporting.dismiss();
              setOpen(false);
            }}
          />
        </PrimaryScope>
      )}
    </>
  );
}
