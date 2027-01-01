import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { useCallback, useEffect, useRef, useState } from "react";

import type { MasterPresetId } from "../../contracts/src/project";
import { formatDuration, formatSaved } from "./format";
import { Sky } from "./Sky";
import { nameSongs, songState, SongWave } from "./song";
import { projectIdOf } from "./Split";

/** A project's source: `analyze.importSource`'s result plus `projectDir` (SPEC A.3). */
export interface ImportedSource {
  projectDir: string;
  name: string;
  sr: number;
  channels: number;
  durationSec: number;
  lufsI: number | null;
  truePeakDbtp: number | null;
  warnings: string[];
  /** Milliseconds since 1970 (0 when unknown). */
  importedAt?: number;
}

/** One song of `project_list`: the import plus what its card shows (SPEC A.1). */
export interface Song extends ImportedSource {
  importedAt: number;
  savedAt: number;
  bpm: number | null;
  /** 4 or 6; null until the song is separated. */
  stemCount: number | null;
  hasGuide: boolean;
  hasDrumLoop: boolean;
  /** Exported audio is inside the song's folder. */
  hasExports: boolean;
  /** The source's coarsest peak file, when there is one. */
  peaks: string | null;
  /** What it is finished with; the default sound when it was never mastered. */
  sound: MasterPresetId;
  /** Why it can't be exported; null when it can. */
  exportProblem: string | null;
}

function SongCard({
  song,
  name,
  onOpen,
}: {
  song: Song;
  name: string;
  onOpen: (source: ImportedSource) => void;
}): React.JSX.Element {
  const state = songState(song);
  const saved = song.savedAt ? formatSaved(song.savedAt) : "";
  const length = formatDuration(song.durationSec);
  const bpm = song.bpm === null ? "" : `${String(song.bpm)} BPM`;
  return (
    <button
      type="button"
      className="song"
      data-state={state.id}
      aria-label={[name, saved, state.text, length, bpm]
        .filter(Boolean)
        .join(", ")}
      onClick={() => {
        onOpen(song);
      }}
    >
      <span className="song-head">
        <strong>{name}</strong>
        <span className="quiet">{saved}</span>
      </span>
      <SongWave path={song.peaks} />
      <span>{state.text}</span>
      <span className="quiet">
        {length}
        {bpm && ` · ${bpm}`}
      </span>
    </button>
  );
}

/** A card's Delete: a trash button, then a question in its place (SPEC §5.3). */
function TrashSong({
  name,
  hasExports,
  onTrash,
}: {
  name: string;
  hasExports: boolean;
  onTrash: () => void;
}): React.JSX.Element {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <button
        type="button"
        className="song-trash"
        aria-label="Delete song"
        title={`Delete “${name}”`}
        onClick={() => {
          setAsking(true);
        }}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M2.5 4h11M6 4V2.5h4V4M4 4l.7 9.5h6.6L12 4M6.5 6.5v4.5M9.5 6.5v4.5" />
        </svg>
      </button>
    );
  }
  return (
    <span className="song-confirm">
      <span>
        Move “{name}” to the macOS Trash?
        {hasExports &&
          " Exports saved inside the song's folder go with it."}{" "}
        The original file stays where it is.
      </span>
      <button
        type="button"
        onClick={() => {
          setAsking(false);
          onTrash();
        }}
      >
        Move to Trash
      </button>
      <button
        type="button"
        onClick={() => {
          setAsking(false);
        }}
      >
        Cancel
      </button>
    </span>
  );
}

/**
 * The first screen (SPEC §5.3): the songs as cards, the last saved first. A dropped or chosen
 * audio file makes a new one (§5.5).
 */
export default function Library({
  active,
  changes,
  onOpen,
  onSettings,
  onTrashed,
}: {
  /** Whether the screen is showing; it takes drops only then. */
  active: boolean;
  /** Goes up when a song's files changed: the list is read again. */
  changes: number;
  onOpen: (source: ImportedSource) => void;
  onSettings: () => void;
  /** The song's folder is in the Trash. */
  onTrashed: (projectDir: string) => void;
}): React.JSX.Element {
  const [songs, setSongs] = useState<Song[]>([]);
  /** Goes up when any job is done: the list is read again. */
  const [jobs, setJobs] = useState(0);
  const [listed, setListed] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** A file is being dragged over the window. */
  const [over, setOver] = useState(false);

  const showing = useRef(active);

  useEffect(() => {
    showing.current = active;
    if (!active) return;
    let alive = true;
    invoke<Song[]>("project_list")
      .then((list) => {
        if (!alive || !Array.isArray(list)) return;
        setSongs(list);
        setListed(true);
      })
      .catch((err: unknown) => {
        if (alive) setError(String(err));
      });
    return () => {
      alive = false;
    };
  }, [active, changes, jobs]);

  // An export that was started from any song may have saved files in the folders of others.
  useEffect(() => {
    const stop = listen("job://done", () => {
      setJobs((n) => n + 1);
    });
    // Outside Tauri (plain browser dev) there are no events.
    stop.catch(() => undefined);
    return () => {
      stop.then((off) => off()).catch(() => undefined);
    };
  }, []);

  const importFile = useCallback(
    (path: string): void => {
      setImporting(true);
      setError(null);
      invoke<ImportedSource>("import_dropped_file", { path })
        .then((source) => {
          // Left the Library meanwhile: the project is in the list on return.
          if (showing.current) onOpen({ ...source, importedAt: Date.now() });
        })
        .catch((err: unknown) => {
          setError(String(err));
        })
        .finally(() => {
          setImporting(false);
        });
    },
    [onOpen],
  );

  const chooseFile = (): void => {
    // Unfiltered, as a drop is: the engine decides what it can read.
    open()
      .then((path) => {
        // Null: the dialog was cancelled.
        if (path !== null) importFile(path);
      })
      .catch((err: unknown) => {
        setError(String(err));
      });
  };

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    // Outside Tauri (plain browser dev) there is no webview to listen to.
    Promise.resolve()
      .then(() =>
        getCurrentWebview().onDragDropEvent((event) => {
          const { payload } = event;
          setOver(payload.type === "enter" || payload.type === "over");
          if (payload.type !== "drop") return;
          const [path] = payload.paths;
          if (path === undefined || !showing.current) return;
          importFile(path);
        }),
      )
      .then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [importFile]);

  const trashSong = (dir: string, name: string): void => {
    setError(null);
    invoke("project_trash", { projectId: projectIdOf(dir) })
      .then(() => {
        onTrashed(dir);
      })
      .catch((err: unknown) => {
        setError(`“${name}” was not deleted. ${String(err)}`);
      });
  };

  const names = nameSongs(songs);
  const empty = listed && songs.length === 0;
  return (
    <>
      <Sky />
      <main className="library">
        <header>
          <h2 id="songs">Your songs</h2>
          <button type="button" onClick={onSettings}>
            Settings
          </button>
          <button type="button" className="primary" onClick={chooseFile}>
            Import a song
          </button>
        </header>
        {error && <p role="alert">{error}</p>}
        {songs.length > 0 && (
          <ul className="songs" aria-labelledby="songs">
            {songs.map((song) => {
              const name = names.get(song.projectDir) ?? song.name;
              return (
                <li key={song.projectDir}>
                  <SongCard song={song} name={name} onOpen={onOpen} />
                  <TrashSong
                    name={name}
                    hasExports={song.hasExports}
                    onTrash={() => {
                      trashSong(song.projectDir, name);
                    }}
                  />
                </li>
              );
            })}
          </ul>
        )}
        <div
          className={empty ? "drop-target empty" : "drop-target"}
          data-over={over || undefined}
        >
          {empty && !importing && <strong>No songs here yet</strong>}
          <p aria-live="polite">
            {importing
              ? "Importing…"
              : "Drop a WAV, FLAC or MP3 here to start a new song"}
          </p>
        </div>
      </main>
    </>
  );
}
