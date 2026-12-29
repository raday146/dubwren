/**
 * The aux layers of the open document (SPEC §4.4.4): each one's waveform, the seam-treated file a
 * looping one plays, and adding a new one. The layers themselves are tracks of the document.
 */

import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";

import type { ProjectDocument, Track } from "../../../contracts/src/project";
import type { TrackFile } from "../prep/types";
import { newLayer, type ImportedLayer } from "./layers";
import { SAMPLE_RATE } from "./rules";

/** What `layer_build_loop` returns (`layer.buildLoop`, A.3). */
interface BuiltLoop {
  loopFile: string;
  periodSamples: number;
}

/** The file a looping layer plays: one period, seam-treated. */
export interface LoopFile {
  /** The file and region it was built for; a change builds it again. */
  key: string;
  path: string;
  periodSec: number;
}

interface Added extends ImportedLayer {
  trackFile: TrackFile;
}

export const loopKey = (t: Track): string =>
  JSON.stringify([t.file, t.loop.startSec ?? null, t.loop.endSec ?? null]);

export interface Layers {
  /** By track id; a layer is not on the timeline before its file is known. */
  files: ReadonlyMap<string, TrackFile>;
  /** By track id; the loops that are built. */
  loops: ReadonlyMap<string, LoopFile>;
  /** Why a loop could not be built, by track id. */
  loopErrors: ReadonlyMap<string, string>;
  error: string | null;
  /** Copies `path` into the project and adds it to the document at `offsetSec`. */
  add: (path: string, offsetSec: number) => Promise<void>;
}

export function useLayers(
  projectId: string,
  doc: ProjectDocument | null,
  edit: (change: (d: ProjectDocument) => ProjectDocument) => void,
): Layers {
  const [files, setFiles] = useState<ReadonlyMap<string, TrackFile>>(new Map());
  const [loops, setLoops] = useState<ReadonlyMap<string, LoopFile>>(new Map());
  const [loopErrors, setLoopErrors] = useState<ReadonlyMap<string, string>>(
    new Map(),
  );
  const [error, setError] = useState<string | null>(null);
  const asked = useRef(new Set<string>());

  const aux = doc?.tracks.filter((t) => t.kind === "aux") ?? [];

  // The waveform of a layer the document already has (a reopened project).
  const wanted = JSON.stringify(aux.map((t) => [t.id, t.name, t.file]));
  useEffect(() => {
    for (const [id, name, file] of JSON.parse(wanted) as [
      string,
      string,
      string,
    ][]) {
      if (asked.current.has(id)) continue;
      asked.current.add(id);
      invoke<TrackFile>("layer_file", { projectId, name, file })
        .then((trackFile) => {
          setFiles((now) => new Map(now).set(id, trackFile));
        })
        .catch((err: unknown) => {
          asked.current.delete(id);
          setError(String(err));
        });
    }
  }, [wanted, projectId]);

  // The seam-treated file of a looping layer, built again when its file or region changes.
  const looping = JSON.stringify(
    aux.filter((t) => t.loop.enabled).map((t) => [t.id, loopKey(t)]),
  );
  const built = useRef(new Map<string, string>());
  useEffect(() => {
    if (!doc) return;
    for (const track of doc.tracks) {
      if (track.kind !== "aux" || !track.loop.enabled) continue;
      const key = loopKey(track);
      if (built.current.get(track.id) === key) continue;
      built.current.set(track.id, key);
      invoke<BuiltLoop>("layer_build_loop", { doc, trackId: track.id })
        .then((loop) => {
          setLoops((now) =>
            new Map(now).set(track.id, {
              key,
              path: loop.loopFile,
              periodSec: loop.periodSamples / SAMPLE_RATE,
            }),
          );
          setLoopErrors((now) => {
            const next = new Map(now);
            next.delete(track.id);
            return next;
          });
        })
        .catch((err: unknown) => {
          if (built.current.get(track.id) === key)
            built.current.delete(track.id);
          setLoopErrors((now) => new Map(now).set(track.id, String(err)));
        });
    }
    // `looping` names exactly what a build depends on; `doc` is only what is sent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [looping]);

  const add = useCallback(
    async (path: string, offsetSec: number): Promise<void> => {
      setError(null);
      try {
        const added = await invoke<Added>("layer_import", { projectId, path });
        asked.current.add(added.id);
        setFiles((now) => new Map(now).set(added.id, added.trackFile));
        edit((d) => ({
          ...d,
          tracks: [...d.tracks, newLayer(added, offsetSec)],
          // Beside a drum loop a layer is an ambience bed, and those are on the bus (§4.8.13).
          hybridBus: d.hybridBus && {
            ...d.hybridBus,
            members: [...d.hybridBus.members, added.id],
          },
        }));
      } catch (err) {
        setError(String(err));
      }
    },
    [projectId, edit],
  );

  return { files, loops, loopErrors, error, add };
}
