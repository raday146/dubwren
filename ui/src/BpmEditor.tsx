import { invoke } from "@tauri-apps/api/core";
import { useEffect, useId, useRef, useState } from "react";
import { flushSync } from "react-dom";

import ErrorNotice from "./ErrorNotice";
import { projectIdOf } from "./Split";

/** `analyze.bpm` result (SPEC A.3). */
interface BpmEstimate {
  bpm: number;
  confidence: number;
  alternatives: number[];
  /** What the core stored: it keeps a tempo the user set earlier over the estimate. */
  project?: { value: number; source: BpmSource };
}

type BpmSource = "estimated" | "user";

/** Same range the core accepts when saving. */
const MIN_BPM = 20;
const MAX_BPM = 400;
/** A pause this long starts a new tap-tempo run. */
const TAP_RESET_MS = 2000;
const TAP_WINDOW = 8;

const round1 = (n: number): number => Math.round(n * 10) / 10;
const inRange = (n: number): boolean =>
  Number.isFinite(n) && n >= MIN_BPM && n <= MAX_BPM;

/** BPM from tap timestamps (ms): the last run without a long pause, or null before two taps. */
export function tapTempo(taps: number[]): number | null {
  let start = 0;
  taps.forEach((t, i) => {
    if (i > 0 && t - (taps[i - 1] ?? t) > TAP_RESET_MS) start = i;
  });
  const run = taps.slice(start).slice(-TAP_WINDOW);
  const first = run[0];
  const last = run.at(-1);
  if (first === undefined || last === undefined || run.length < 2) return null;
  const meanInterval = (last - first) / (run.length - 1);
  return round1(60000 / meanInterval);
}

interface Props {
  projectDir: string;
  /** Told when the core has written a tempo (an estimate or the user's). */
  onSaved?: () => void;
}

/**
 * The project's tempo in the song's header (SPEC §5.3): the engine's estimate, which opens the
 * controls to change it by typing, ½×, 2× and tap-tempo.
 */
export default function BpmEditor({
  projectDir,
  onSaved,
}: Props): React.JSX.Element {
  const [bpm, setBpm] = useState<number | null>(null);
  const [source, setSource] = useState<BpmSource>("estimated");
  const [draft, setDraft] = useState("");
  const [failed, setFailed] = useState<{
    /** What the closed menu says of it. */
    short: string;
    message: string;
    retry: () => void;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const hintId = useId();
  const [open, setOpen] = useState(false);
  const menu = useRef<HTMLDetailsElement>(null);
  // A click anywhere else closes it, as any menu.
  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent): void => {
      if (!menu.current?.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", onDown);
    return () => {
      window.removeEventListener("pointerdown", onDown);
    };
  }, [open]);
  const projectId = projectIdOf(projectDir);
  const taps = useRef<number[]>([]);
  /** The user chose a tempo: a late estimate must not replace it. */
  const chosen = useRef(false);
  /** The field holds what the user is typing: a late estimate must not replace that either. */
  const typing = useRef(false);

  useEffect(() => {
    let current = true;
    invoke<BpmEstimate>("estimate_project_bpm", { projectId })
      .then((estimate) => {
        onSaved?.();
        if (!current || chosen.current) return;
        const stored = estimate.project;
        const value = stored?.value ?? estimate.bpm;
        setBpm(value);
        if (!typing.current) setDraft(String(value));
        setSource(stored?.source ?? "estimated");
      })
      .catch((err: unknown) => {
        if (!current) return;
        setOpen(true);
        setFailed({
          short: "No tempo found",
          message: String(err),
          retry: () => {
            setFailed(null);
            setAttempt((n) => n + 1);
          },
        });
      });
    return () => {
      current = false;
    };
  }, [projectId, attempt, onSaved]);

  function save(value: number): void {
    setFailed(null);
    invoke("save_project_bpm", {
      projectId,
      value,
      source: "user",
    }).then(onSaved, (err: unknown) => {
      setOpen(true);
      setFailed({
        short: "Not saved",
        message: String(err),
        retry: () => {
          save(value);
        },
      });
    });
  }

  /** Applies the user's choice and saves it; out-of-range values are dropped. */
  function choose(value: number): void {
    const next = round1(value);
    typing.current = false;
    if (!inRange(next)) {
      setDraft(bpm === null ? "" : String(bpm));
      return;
    }
    chosen.current = true;
    setBpm(next);
    setDraft(String(next));
    setSource("user");
    save(next);
  }

  function tap(): void {
    taps.current = [...taps.current, performance.now()].slice(-TAP_WINDOW * 2);
    const tempo = tapTempo(taps.current);
    if (tempo !== null) choose(tempo);
  }

  function commitDraft(): void {
    const typed = Number(draft);
    if (draft.trim() !== "" && typed !== bpm) choose(typed);
    else {
      typing.current = false;
      setDraft(bpm === null ? "" : String(bpm));
    }
  }

  return (
    <details
      ref={menu}
      className="tempo-menu"
      open={open}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        // Leaving the field saves what it holds, so it holds the tempo again before that.
        flushSync(() => {
          setDraft(bpm === null ? "" : String(bpm));
        });
        typing.current = false;
        setOpen(false);
        menu.current?.querySelector("summary")?.focus();
      }}
    >
      <summary
        className="num"
        onClick={(event) => {
          // React holds `open`, so the browser may not toggle it too.
          event.preventDefault();
          setOpen(!open);
        }}
      >
        {bpm === null ? "Set the BPM" : `${String(bpm)} BPM`}
        {failed && <span className="failed">{failed.short}</span>}
      </summary>
      <div role="group" aria-label="Tempo" className="tempo">
        <label>
          Tempo{" "}
          <input
            type="number"
            aria-describedby={hintId}
            step="0.1"
            min={MIN_BPM}
            max={MAX_BPM}
            value={draft}
            onChange={(e) => {
              typing.current = true;
              setDraft(e.target.value);
            }}
            onBlur={commitDraft}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitDraft();
            }}
          />{" "}
          BPM
        </label>{" "}
        <button type="button" onClick={() => bpm !== null && choose(bpm / 2)}>
          ½×
        </button>
        <button type="button" onClick={() => bpm !== null && choose(bpm * 2)}>
          2×
        </button>
        <button type="button" onClick={tap}>
          Tap
        </button>
        {bpm !== null && (
          <small> {source === "user" ? "set by you" : "estimated"}</small>
        )}
        <small id={hintId} className="hint">
          Used for the bar grid and loops. Doesn't change playback speed.
        </small>
        {failed && (
          <ErrorNotice
            message={failed.message}
            action={{ label: "Try again", run: failed.retry }}
            report={{ projectId, error: failed.message }}
          />
        )}
      </div>
    </details>
  );
}
