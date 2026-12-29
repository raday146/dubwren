/**
 * A song's Export screen (SPEC §4.7.5, §5.3): which files, their quality, the song details that
 * go into them, and more songs. The card at the bottom says what will be saved, then how far it is,
 * then what was measured in the files.
 */

import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { useEffect, useId, useRef, useState } from "react";

import type {
  ExportSettings,
  ProjectDocument,
  Track,
} from "../../../contracts/src/project";
import { APP_NAME } from "../appName";
import CopyDiagnostics from "../CopyDiagnostics";
import type { DocumentStore } from "../documentStore";
import ErrorNotice from "../ErrorNotice";
import { formatDuration } from "../format";
import { dialogOpen, letterOf } from "../keys";
import type { Song } from "../Library";
import { signed } from "../master/checks";
import { isChanged, NEVER_MASTERED } from "../master/presets";
import SoloNote from "../master/SoloNote";
import { RANK, usePrimary } from "../primary";
import ProgressBar from "../ProgressBar";
import { nameSongs } from "../song";
import { projectIdOf } from "../Split";
import { useProjectDocument } from "../useProjectDocument";
import { trackName, WORDS } from "../words";
import {
  STOPPING,
  type FileKind,
  type Outcome,
  type SongExport,
} from "./useSongExport";

const SOUNDS = { safe: "Safe", warm: "Warm", vintage: "Vintage" };

/** In the order the core makes them, with what their names end in. */
const FILES: {
  kind: FileKind;
  name: string;
  ending: string;
  format: string;
}[] = [
  {
    kind: "master",
    name: "Finished song",
    ending: ".wav",
    format: "WAV, 24-bit",
  },
  {
    kind: "mp3",
    name: "Also save an MP3",
    ending: ".mp3",
    format: "MP3, 320 kbps",
  },
  {
    kind: "mix",
    name: WORDS.mixOnly,
    ending: " (Mix).wav",
    format: "WAV, 32-bit float",
  },
  {
    kind: "stems",
    name: "Stems from your mix",
    ending: " (Stems)",
    format: "WAV, 32-bit float",
  },
];

const RATES = [
  { value: 44100, label: "44.1 kHz, music" },
  { value: 48000, label: "48 kHz, video" },
] as const;

const PHASES: Record<string, string> = {
  mastering: "Mastering and saving…",
  mp3: "Saving the MP3…",
  mixing: "Saving the mix…",
  stems: "Saving the stems…",
  [STOPPING]: "Stopping…",
};

/** Above this the result says so (§4.7.5). */
const MP3_PEAK_DBTP = -1;

const DONE = "M2 7.5l3.5 3.5L12 3.5";
const FAILED = "M7 1.5L13 12.5H1z M7 5.5v3 M7 10v1";

/** "Music, Dubwren, 9 AM": a folder as the Finder shows it, from the home folder on. */
function folderWords(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts.slice(parts[0] === "Users" ? 2 : 0).join(", ");
}

/** As its row on Mix is called. */
function nameOfTrack({ id, kind, name, drumLoop }: Track): string {
  if (kind === "stem") return trackName(id);
  return drumLoop ? WORDS.drumLoop : name;
}

function soundOf(doc: ProjectDocument): string {
  const master = doc.master ?? NEVER_MASTERED;
  const { presetId, loudnessTarget: target } = master;
  return [
    `Mastered: ${SOUNDS[presetId]}${isChanged(master) ? " (changed)" : ""}`,
    target === null ? "loudness as it is" : `${signed(target, 0)} LUFS`,
  ].join(", ");
}

/** What is not in the stems (§4.7.5): Room and Glue work on all tracks together. */
function missingInStems({ hybridBus: bus }: ProjectDocument): string | null {
  if (!bus?.enabled) return null;
  const on = [bus.room.enabled && "Room", bus.glue.enabled && "Glue"].filter(
    Boolean,
  );
  if (on.length === 0) return null;
  return `${on.join(" and ")} ${on.length > 1 ? "work" : "works"} on all tracks together, so ${on.length > 1 ? "they are" : "it is"} not in the stems.`;
}

function Mark({ failed }: { failed: boolean }): React.JSX.Element {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 14 14"
      aria-hidden="true"
      data-failed={failed || undefined}
    >
      <path d={failed ? FAILED : DONE} />
    </svg>
  );
}

type Result = Outcome["songs"][number];

function measured({
  kind,
  lufsI,
  truePeakDbtp,
}: Result["files"][number]): string {
  if (kind === "stems") return "One file per track";
  if (lufsI === null || truePeakDbtp === null) {
    return "Nothing to measure: the file is silent";
  }
  // An MP3's encoder can raise peaks; two decimals, so that -0.96 does not read as -1.0.
  const over = kind === "mp3" && truePeakDbtp > MP3_PEAK_DBTP;
  const read = `Measured in the file: ${signed(lufsI, 1)} LUFS, peak ${signed(truePeakDbtp, over ? 2 : 1)} dBTP`;
  return over
    ? `${read}, above ${signed(MP3_PEAK_DBTP, 1)} dBTP: MP3 can raise peaks. The WAV is as it was.`
    : read;
}

function SongResult({
  song,
  name,
  onShow,
}: {
  song: Result;
  /** Said when there are several songs. */
  name: string | null;
  onShow: (path: string) => void;
}): React.JSX.Element {
  const [first] = song.files;
  return (
    <li>
      <Mark failed={song.error !== null} />
      <div>
        {name && <strong>{name}</strong>}
        {song.error && <p>{song.error.message}</p>}
        {song.files.map((file) => (
          <p key={file.path}>
            {file.name}
            <small>{measured(file)}</small>
          </p>
        ))}
      </div>
      {first && (
        <button
          type="button"
          aria-label={name ? `Show ${name} in Finder` : undefined}
          onClick={() => {
            onShow(first.path);
          }}
        >
          Show in Finder
        </button>
      )}
    </li>
  );
}

/** What came of an export, in a line. */
function headline(outcome: Outcome, asked: number): string {
  const ready = outcome.songs.filter((song) => !song.error).length;
  if (outcome.cancelled) {
    return ready === 0 && outcome.songs.length === 0
      ? "Export cancelled. No new files."
      : `Export cancelled. ${String(ready)} of ${String(asked)} songs are saved.`;
  }
  if (asked === 1) {
    return ready ? "Your song is ready" : "Your song could not be exported";
  }
  return ready === asked
    ? `${String(asked)} songs are ready`
    : `${String(ready)} of ${String(asked)} songs are ready`;
}

/** ⌘E is the Export button (SPEC §5.5), also from a text field. */
function useExportKey(run: (() => void) | null): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.repeat || !event.metaKey || letterOf(event) !== "e") return;
      if (event.ctrlKey || event.altKey || event.shiftKey) return;
      if (dialogOpen()) return;
      event.preventDefault();
      run?.();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  });
}

/** The Library's songs, read again when this one was saved: whether each can be exported. */
function useSongs(savedAt: string | undefined): {
  songs: Song[];
  error: string | null;
} {
  const [songs, setSongs] = useState<Song[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (savedAt === undefined) return;
    let alive = true;
    invoke<Song[]>("project_list")
      .then((list) => {
        if (!alive) return;
        setSongs(list);
        setError(null);
      })
      .catch((err: unknown) => {
        if (alive) setError(String(err));
      });
    return () => {
      alive = false;
    };
  }, [savedAt]);
  return { songs, error };
}

/** The core's name for the song's files: only it knows what a name may not have. */
function useFileName(doc: ProjectDocument | null): string | null {
  const [name, setName] = useState<string | null>(null);
  const key = doc && JSON.stringify([doc.name, doc.export]);
  useEffect(() => {
    if (key === null) return;
    let alive = true;
    invoke<string>("export_name", { doc })
      .then((next) => {
        if (alive) setName(next);
      })
      .catch((err: unknown) => {
        console.warn("The file name could not be read:", err);
      });
    return () => {
      alive = false;
    };
    // `key` is all of the document that the name is made of.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return name;
}

export default function Export({
  projectId,
  projectDir,
  store,
  exporting,
  onOpenMix,
}: {
  projectId: string;
  projectDir: string;
  store: DocumentStore;
  /** The song's, not this screen's: an export goes on, and its result stays, without it. */
  exporting: SongExport;
  onOpenMix: () => void;
}): React.JSX.Element {
  const { doc, error, edit, reload } = useProjectDocument(projectId, store);
  const { choice, choose, state, asked, outcome } = exporting;
  const { songs, error: listError } = useSongs(doc?.updatedAt);
  const fileName = useFileName(doc);
  const [failure, setFailure] = useState<string | null>(null);
  const card = useRef<HTMLElement>(null);
  /** One visit to a text field is one undo step. */
  const visit = useRef("");
  const ids = {
    title: useId(),
    files: useId(),
    details: useId(),
    more: useId(),
    rate: useId(),
    why: useId(),
  };

  const names = nameSongs(songs);
  const nameOf = (id: string): string =>
    [...names].find(([dir]) => projectIdOf(dir) === id)?.[1] ?? id;
  const idOf = (song: Song): string => projectIdOf(song.projectDir);
  const problem = songs.find((song) => idOf(song) === projectId)?.exportProblem;
  const others = songs.filter((song) => idOf(song) !== projectId);
  const more = others
    .filter((song) => !song.exportProblem && choice.more.includes(idOf(song)))
    .map(idOf);

  const running = state.kind === "running";
  const cancelled = outcome?.cancelled === true && outcome.songs.length === 0;
  const result = cancelled ? null : outcome;
  // Also under an error: another folder may be what helps.
  const ready = !running && !result;
  const finished = choice.files.includes("master");
  // The MP3 is made of the finished song, and goes with it.
  const files = choice.files.filter((kind) => kind !== "mp3" || finished);
  const why =
    files.length === 0
      ? "Choose at least one file to export."
      : problem
        ? `This song can't be exported. ${problem.replace(/\.?$/, ".")}`
        : null;

  // The button that was pressed goes away; the focus stays at its card.
  const from = (action: () => void) => (): void => {
    setFailure(null);
    card.current?.focus();
    action();
  };
  const run = (projectIds: string[]): void => {
    from(() => {
      exporting.start(projectIds);
    })();
  };
  const start = (): void => {
    run([projectId, ...more]);
  };
  const loaded = doc !== null && doc.tracks.length > 0;
  const canStart = loaded && ready && why === null;
  useExportKey(canStart ? start : null);
  const primary = usePrimary(ready ? RANK.export : null);
  const failed = result?.songs.filter((song) => song.error) ?? [];
  const retryIsPrimary = usePrimary(failed.length > 0 ? RANK.jobError : null);

  const chooseFolder = (): void => {
    open({ directory: true })
      .then((folder) => {
        if (folder !== null) choose({ folder });
      })
      .catch((err: unknown) => {
        setFailure(String(err));
      });
  };
  const show = (path: string): void => {
    setFailure(null);
    invoke("export_reveal", { path }).catch((err: unknown) => {
      setFailure(String(err));
    });
  };
  const toggle = <T,>(all: T[], one: T): T[] =>
    all.includes(one) ? all.filter((x) => x !== one) : [...all, one];

  const field = (
    key: keyof ExportSettings,
    label: string,
    /** For a number: how many digits, and nothing else. */
    digits?: number,
  ): React.JSX.Element => (
    <label>
      {label}
      <input
        type="text"
        inputMode={digits ? "numeric" : undefined}
        value={doc?.export[key] ?? ""}
        onFocus={() => {
          visit.current = `${key}-${String(performance.now())}`;
        }}
        onChange={({ target }) => {
          const value = digits
            ? target.value.replace(/\D/g, "").slice(0, digits)
            : target.value;
          edit(
            (d) => ({ ...d, export: { ...d.export, [key]: value } }),
            visit.current,
          );
        }}
      />
    </label>
  );

  const says = (): string => {
    if (state.kind === "running") return PHASES[state.phase] ?? "Starting…";
    if (outcome) return headline(outcome, asked.length);
    return "";
  };
  const at =
    state.kind === "running" && state.projectId
      ? asked.indexOf(state.projectId)
      : -1;
  const missing = doc && missingInStems(doc);
  const soloed = (doc?.tracks ?? []).filter((t) => t.solo);

  return (
    <main className="export-screen">
      {error && (
        <ErrorNotice
          message={error}
          action={{ label: "Try again", run: reload }}
          report={{ projectId, error }}
        />
      )}
      {!doc ? (
        !error && <p>Opening the song…</p>
      ) : !loaded ? (
        <p>No stems yet. Separate the track on Split first.</p>
      ) : (
        <>
          <div className="choose-head">
            <h2>What do you want to save?</h2>
            <span>New files only. Your song in {APP_NAME} stays as it is.</span>
          </div>
          <SoloNote
            names={soloed.map(nameOfTrack)}
            what="exported"
            onOpenMix={onOpenMix}
          />
          <fieldset className="export-columns" disabled={running}>
            <section aria-labelledby={ids.files} className="fit">
              <h3 id={ids.files}>Files</h3>
              {FILES.map(({ kind, name, format }) => (
                <label
                  key={kind}
                  className="tick"
                  data-tip={kind === "mp3" ? undefined : `file-${kind}`}
                  data-sub={kind === "mp3" || undefined}
                >
                  <input
                    aria-describedby={
                      kind === "mp3" ? undefined : `tip-file-${kind}`
                    }
                    type="checkbox"
                    disabled={kind === "mp3" && !finished}
                    checked={
                      choice.files.includes(kind) &&
                      (kind !== "mp3" || finished)
                    }
                    onChange={() => {
                      choose({ files: toggle(choice.files, kind) });
                    }}
                  />
                  <span>
                    <strong>{name}</strong>
                    <span>
                      {kind === "master"
                        ? soundOf(doc)
                        : kind === "mp3"
                          ? "The finished song once more, to send or upload"
                          : kind === "mix"
                            ? "For another mastering tool or engineer"
                            : "One file per track, with your volume, pan and cuts"}
                    </span>
                    {kind === "stems" && missing && <span>{missing}</span>}
                    <span className="format">{format}</span>
                  </span>
                </label>
              ))}
              <div className="quality">
                <strong id={ids.rate}>Quality</strong>
                <span
                  role="radiogroup"
                  aria-labelledby={ids.rate}
                  className="segmented"
                >
                  {RATES.map(({ value, label }) => (
                    <label key={value} data-tip={`rate-${value}`}>
                      <input
                        aria-describedby={`tip-rate-${value}`}
                        type="radio"
                        name={ids.rate}
                        checked={choice.sampleRate === value}
                        onChange={() => {
                          choose({ sampleRate: value });
                        }}
                      />
                      {label}
                    </label>
                  ))}
                </span>
              </div>
            </section>
            <section aria-labelledby={ids.details} className="fit">
              <h3 id={ids.details}>
                Song details <span>(optional)</span>
              </h3>
              {field("title", "Title")}
              {field("artist", "Artist")}
              {field("album", "Album")}
              {field("genre", "Genre")}
              {field("year", "Year", 4)}
              {field("track", "Track number", 3)}
              <p className="info">
                Only what you write here goes into the file. Check your
                distributor&apos;s rules on naming AI in your release.
              </p>
            </section>
            {(others.length > 0 || listError) && (
              <section aria-labelledby={ids.more} className="fit more-songs">
                <h3 id={ids.more}>Export more songs too</h3>
                <p className="info">
                  Each song keeps its own sound from Master.
                </p>
                {listError && <p role="alert">{listError}</p>}
                <ul>
                  {others.map((song) => (
                    <li key={song.projectDir}>
                      <label className="tick">
                        <input
                          type="checkbox"
                          disabled={song.exportProblem !== null}
                          checked={more.includes(idOf(song))}
                          onChange={() => {
                            choose({ more: toggle(more, idOf(song)) });
                          }}
                        />
                        <span>
                          <strong>{names.get(song.projectDir)}</strong>
                          <span>
                            {song.exportProblem ??
                              `Mastered: ${SOUNDS[song.sound]}`}
                          </span>
                        </span>
                        <span className="num">
                          {formatDuration(song.durationSec)}
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </fieldset>
          <section
            ref={card}
            tabIndex={-1}
            aria-label="Export"
            className="fit export-card"
            data-done={(result && failed.length === 0) || undefined}
          >
            <p role="status">{says()}</p>
            {ready && (
              <div className="export-row">
                <div>
                  <strong id={ids.why}>
                    {why ??
                      (fileName !== null &&
                        FILES.filter(({ kind }) => files.includes(kind))
                          .map(({ ending }) => fileName + ending)
                          .join(", ") +
                          (more.length > 0
                            ? ` and ${String(more.length)} more ${more.length > 1 ? "songs" : "song"}`
                            : ""))}
                  </strong>
                  <p className="info">
                    {choice.folder === null && more.length > 0
                      ? "Each song will be saved in its own exports folder"
                      : `Will be saved in ${folderWords(choice.folder ?? `${projectDir}/renders/exports`)}`}
                  </p>
                </div>
                {choice.folder !== null && (
                  <button
                    type="button"
                    onClick={() => {
                      choose({ folder: null });
                    }}
                  >
                    Use the song&apos;s folder
                  </button>
                )}
                <button type="button" onClick={chooseFolder}>
                  Choose another folder
                </button>
              </div>
            )}
            {state.kind === "running" && state.phase !== STOPPING && (
              <div className="export-row">
                <div>
                  {asked.length > 1 && at >= 0 && (
                    <p>
                      Song {at + 1} of {asked.length}: {nameOf(asked[at] ?? "")}
                    </p>
                  )}
                  <ProgressBar label="Export progress" pct={state.pct} />
                  <p className="info">It goes on if you leave this screen.</p>
                </div>
                <button type="button" onClick={from(exporting.cancel)}>
                  Cancel
                </button>
              </div>
            )}
            {state.kind === "failed" && (
              <ErrorNotice
                message={state.error.message}
                action={{
                  label: "Try again",
                  run: () => {
                    run(asked);
                  },
                }}
                report={{ projectId, choice, error: state.error }}
                rank={RANK.jobError}
              />
            )}
            {result && !running && (
              <>
                <ul>
                  {result.songs.map((song) => (
                    <SongResult
                      key={song.projectId}
                      song={song}
                      name={asked.length > 1 ? nameOf(song.projectId) : null}
                      onShow={show}
                    />
                  ))}
                </ul>
                <div className="export-buttons">
                  {failed.length > 0 && (
                    <>
                      <CopyDiagnostics
                        report={{ projectId, choice, songs: failed }}
                      />
                      <button
                        type="button"
                        className={retryIsPrimary ? "primary" : undefined}
                        onClick={() => {
                          run(failed.map((song) => song.projectId));
                        }}
                      >
                        {asked.length > 1
                          ? "Try the failed songs again"
                          : "Try again"}
                      </button>
                    </>
                  )}
                  <button type="button" onClick={from(exporting.dismiss)}>
                    {failed.length === result.songs.length
                      ? "Back"
                      : "Export again"}
                  </button>
                </div>
              </>
            )}
            {failure && <p role="alert">{failure}</p>}
          </section>
          <footer className="split-actions">
            <p>Runs on this Mac. Nothing is uploaded.</p>
            {ready && (
              <button
                type="button"
                className={primary ? "primary" : undefined}
                disabled={!canStart}
                aria-describedby={why ? ids.why : undefined}
                onClick={start}
              >
                Export
              </button>
            )}
          </footer>
        </>
      )}
    </main>
  );
}
