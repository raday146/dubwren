/**
 * What the Master screen plays (SPEC §4.7.3): the mix, the live preview, and the exact preview of
 * the marked 30 seconds, on one transport and the project's shared audio. The screen shows what
 * this returns and calls its functions; it needs nothing of the graph.
 */

import { convertFileSrc } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ProjectDocument } from "../../../contracts/src/project";
import type { DocumentStore, Edit } from "../documentStore";
import type { BufferCache } from "../mix/bufferCache";
import { buildMixGraph, type MixGraph } from "../mix/graph";
import { buildMonitor, type Monitor } from "../mix/monitor";
import { getMonitor, useMonitor } from "../mix/monitorPreference";
import {
  mixTracks,
  playableStems,
  songSeconds,
  type MixTrack,
} from "../mix/playable";
import { useBusJob, type BusError } from "../mix/useBusJob";
import { useCoreTracks } from "../mix/useCoreTracks";
import { useDuckControl } from "../mix/useDuckControl";
import { useLayers } from "../mix/useLayers";
import type {
  LevelWatcher,
  LoopRange,
  PlayableStem,
  Rack,
  TransportState,
} from "../stemPlayer";
import { usePlayback, type Transport } from "../usePlayback";
import { useProjectDocument } from "../useProjectDocument";
import { Listener, liveGainDb, matched, mixLoudness, soundOf } from "./level";
import { NEVER_MASTERED } from "./presets";
import { buildMasterSection, type Heard, type MasterSection } from "./section";

/** How much of the song the exact preview is. */
export const PREVIEW_SEC = 30;
/** The exact preview's voice in the player; no track has this id. */
const EXACT = "exact preview";
/** Its file is in the graph this long after the player was given it: start, fade and latency. */
const SOUNDING_MS = 120;
/** The live preview's level follows what was heard in steps of this, so that it never wavers. */
const STEP_DB = 0.5;

/** What `render_preview` returns (Appendix A.1). */
export interface ExactPreview {
  path: string;
  startSec: number;
  durationSec: number;
  /** Of these 30 seconds, as all but the last; `null` when there is nothing to measure. */
  lufsI: number | null;
  shortTermMaxLufs: number | null;
  truePeakDbtp: number | null;
  lra: number | null;
  mixLufsI: number | null;
  /** The whole mix. */
  songMixLufsI: number | null;
  renderMs: number;
}

export type ExactState =
  | { kind: "none" }
  /** `pct` is the render's own progress. */
  | { kind: "making"; pct: number }
  /** The finished file's own samples, for the song as it is now. */
  | { kind: "ready"; preview: ExactPreview }
  /** The song has changed since; the live preview plays. */
  | { kind: "old"; preview: ExactPreview };

export type Compare = "mix" | "mastered";

export interface MasterPlayback {
  /** The song's document, and its edits; `null` until it is read. */
  doc: ProjectDocument | null;
  edit: (change: Edit, gesture?: string) => void;
  store: DocumentStore;
  /** What the song is made of; `null` until it is known. */
  tracks: MixTrack[] | null;
  state: TransportState;
  /** The audio is not all read yet. */
  loading: boolean;
  error: string | null;
  /** Reads everything again after an `error`. */
  retry: () => void;
  /** Length, seeking and position, as the waveforms take them. */
  transport: Transport;
  toggle: () => void;
  stop: () => void;
  compare: Compare;
  setCompare: (to: Compare) => void;
  /** What sounds: "Mastered" is the exact preview when it is ready and plays, else the live one. */
  heard: Heard;
  /** Whether "Same loudness" may be said: both sides were measured. Else "About the same". */
  loudness: "same" | "about";
  /** The marked part of the song. */
  marker: LoopRange;
  /** Moves the marker to start at `sec`, as far as the song allows. */
  setMarker: (sec: number) => void;
  exact: ExactState;
  /** The exact preview is of the marked part; the marker may have moved since. */
  exactIsMarked: boolean;
  exactError: BusError | null;
  /** Renders the marked part through the engine and plays it. */
  makeExact: () => void;
  cancelExact: () => void;
  /** Plays the exact preview that is ready, over and over, with "Mastered" chosen. */
  playExact: () => void;
  /** Meters: `master` is the level of what is heard, `correlation` its left and right. */
  watchLevel: (name: string, watcher: LevelWatcher) => () => void;
}

type MasterRack = Rack &
  Pick<MixGraph, "update"> & { monitor: Monitor; section: MasterSection };

function buildRack(
  ctx: AudioContext,
  onBusError: (message: string) => void,
  onBusReady: () => void,
): MasterRack {
  const graph = buildMixGraph(ctx, [], null, onBusError, onBusReady);
  graph.master.disconnect(ctx.destination);
  const section = buildMasterSection(
    ctx,
    graph.master,
    graph.latencySec,
    onBusError,
  );
  const monitor = buildMonitor(
    ctx,
    section.output,
    ctx.destination,
    getMonitor(),
  );
  const exact = ctx.createGain();
  exact.connect(section.exact);
  return {
    ...graph,
    strip: (id) =>
      id === EXACT ? { input: exact, gate: exact } : graph.strip(id),
    latencySec: () => graph.latencySec() + section.latencySec,
    moved: section.follow,
    monitor,
    section,
    buses: [
      ["master", section.output],
      ["correlation", section.output],
      ["mix", graph.master],
      ["live", section.live],
    ],
  };
}

function inside(sec: number, { startSec, endSec }: LoopRange): boolean {
  return sec >= startSec && sec < endSec;
}

const rangeOf = ({ startSec, durationSec }: ExactPreview): LoopRange => ({
  startSec,
  endSec: startSec + durationSec,
});

export function useMasterPlayback({
  projectId,
  coreWrites,
  store,
  audio,
}: {
  projectId: string;
  /** See `Mix`. */
  coreWrites: number;
  store?: DocumentStore;
  /** The project's decoded audio, shared with Split and Mix. */
  audio?: BufferCache;
}): MasterPlayback {
  const {
    doc,
    error: docError,
    edit,
    reload,
    store: documents,
  } = useProjectDocument(projectId, store);
  const [busError, setBusError] = useState<string | null>(null);
  const playback = usePlayback(
    { rack: (ctx, onBusReady) => buildRack(ctx, setBusError, onBusReady) },
    audio,
  );
  const { connect, sync, watch, watchLevel, setLoop } = playback;
  const rack = useCallback(() => connect() as MasterRack, [connect]);

  // The mix, as the Mix screen plays it.
  const { rows, rowsError, retryRows } = useCoreTracks(
    projectId,
    coreWrites,
    reload,
  );
  const layers = useLayers(projectId, doc, edit);
  const duck = useDuckControl(doc);
  const tracks = useMemo(
    () => (doc && rows ? mixTracks(doc, doc.tracks, rows, layers.files) : []),
    [doc, rows, layers.files],
  );
  const duration = useMemo(() => songSeconds(tracks), [tracks]);
  useEffect(() => {
    if (doc) rack().update(doc.tracks, doc.hybridBus);
  }, [doc, rack]);
  const monitor = useMonitor();
  useEffect(() => {
    rack().monitor.set(monitor);
  }, [monitor, rack]);

  // The marked part.
  const [marked, setMarked] = useState<number | null>(null);
  const markerSec = Math.min(PREVIEW_SEC, duration);
  const lastStart = duration - markerSec;
  const startSec = Math.min(Math.max(0, marked ?? lastStart / 2), lastStart);
  const marker = { startSec, endSec: startSec + markerSec };

  // The exact preview belongs to the sound it was made from: an undo brings it back.
  const master = doc?.master ?? NEVER_MASTERED;
  const sound = useMemo(
    () => (doc ? soundOf(doc, doc.master ?? NEVER_MASTERED) : null),
    [doc],
  );
  const job = useBusJob<ExactPreview>("render_preview", projectId, documents);
  const { cancel: cancelExact } = job;
  const [made, setMade] = useState<{
    preview: ExactPreview;
    sound: string;
    /** Of the mix alone, which the settings here do not change. */
    mix: string;
  } | null>(null);
  const ready = made !== null && made.sound === sound ? made.preview : null;

  // Another one takes its place, or the screen goes: its decoded audio is no use then.
  const madePath = made?.preview.path;
  useEffect(() => {
    if (madePath === undefined) return;
    return () => audio?.retire(convertFileSrc(madePath));
  }, [madePath, audio]);

  const [compare, setCompare] = useState<Compare>("mastered");
  /** The exact preview is wanted; it is heard once its file is in the graph (`sounding`). */
  const [wantsExact, setWantsExact] = useState(false);
  const [sounding, setSounding] = useState<string | null>(null);
  const exactPlays = wantsExact && ready !== null && sounding === ready.path;
  const heard: Heard =
    compare === "mix" ? "mix" : exactPlays ? "exact" : "live";

  const stems = useMemo(() => {
    const all: PlayableStem[] = playableStems(tracks, duration, {
      loops: layers.loops,
      bus: doc?.hybridBus,
      control: duck.control,
    });
    if (!ready || all.length === 0) return all;
    all.push({
      name: EXACT,
      url: convertFileSrc(ready.path),
      muted: false,
      place: {
        offsetSec: ready.startSec,
        loopSec: null,
        lengthSec: ready.durationSec,
        songSec: duration,
      },
    });
    return all;
  }, [tracks, duration, layers.loops, doc?.hybridBus, duck.control, ready]);
  const current = useRef(stems);
  const wanted = JSON.stringify(stems);
  const [loaded, setLoaded] = useState("");
  const readyPath = ready?.path ?? null;
  /** The preview that was just made: it plays once the player has its file. */
  const fresh = useRef<ExactPreview | null>(null);
  const starter = useRef<(preview: ExactPreview) => void>(() => undefined);
  useEffect(() => {
    const next = JSON.parse(wanted) as PlayableStem[];
    current.current = next;
    if (next.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let left = false;
    void sync(next, []).then(() => {
      if (left) return;
      setLoaded(wanted);
      timer = setTimeout(() => {
        setSounding(readyPath);
        const preview = fresh.current;
        fresh.current = null;
        // Overtaken by an edit, it is old before it was heard.
        if (preview?.path === readyPath) starter.current(preview);
      }, SOUNDING_MS);
    });
    return () => {
      left = true;
      clearTimeout(timer);
    };
  }, [wanted, sync, readyPath]);

  // How loud the two are. The exact preview comes with both measurements; the live one is judged
  // by the meters, from what has sounded.
  const [ears] = useState(() => ({
    mix: new Listener(),
    live: new Listener(),
    /** The mix over the same stretch as `live`: two parts of a song are not compared. */
    beside: new Listener(),
  }));
  const [heardMix, setHeardMix] = useState<number | null>(null);
  const [liveOver, setLiveOver] = useState<number | null>(null);
  const mixIs = useMemo(
    () => (doc ? soundOf(doc, NEVER_MASTERED) : null),
    [doc],
  );
  const mixLufs = mixLoudness(
    made && made.mix === mixIs ? made.preview.songMixLufsI : null,
    heardMix,
    doc?.source.lufsI ?? null,
  );
  const gainDb = useMemo(() => liveGainDb(master, mixLufs), [master, mixLufs]);
  useEffect(() => {
    ears.live.clear();
    ears.beside.clear();
    rack().section.set(master, gainDb);
  }, [master, gainDb, rack, ears]);
  useEffect(() => {
    const steady =
      (next: number) =>
      (now: number | null): number =>
        now !== null && Math.abs(next - now) < STEP_DB ? now : next;
    const stops = [
      watchLevel("mix", (level) => {
        if (level) {
          ears.mix.add(level.rms);
          ears.beside.add(level.rms);
        }
        const mix = ears.mix.level();
        if (mix !== null) setHeardMix(steady(mix));
      }),
      watchLevel("live", (level) => {
        if (level) ears.live.add(level.rms);
        const [mix, live] = [ears.beside.level(), ears.live.level()];
        if (mix !== null && live !== null) setLiveOver(steady(live - mix));
      }),
    ];
    return () => {
      stops.forEach((stop) => {
        stop();
      });
    };
  }, [watchLevel, ears]);
  const measured =
    exactPlays && ready.lufsI !== null && ready.mixLufsI !== null
      ? ready.lufsI - ready.mixLufsI
      : null;
  const louderDb =
    measured ??
    liveOver ??
    (master.loudnessTarget === null ? 0 : master.loudnessTarget - mixLufs);
  const levels = matched(louderDb);
  const level = compare === "mix" ? levels.mix : levels.mastered;
  useEffect(() => {
    rack().section.show(heard, level);
  }, [heard, level, rack]);

  // The exact preview goes round in its own 30 seconds; the live one plays on through the song.
  const { state, play, pause, stop, seek } = playback;
  const loop = wantsExact && ready ? rangeOf(ready) : null;
  const loopKey = loop && JSON.stringify(loop);
  useEffect(() => {
    setLoop(loopKey === null ? null : (JSON.parse(loopKey) as LoopRange));
  }, [loopKey, setLoop]);
  const position = useCallback((): number => {
    let at = 0;
    watch((sec) => {
      at = sec;
    })();
    return at;
  }, [watch]);
  const start = useCallback(
    (preview: ExactPreview): void => {
      const range = rangeOf(preview);
      setWantsExact(true);
      setCompare("mastered");
      // Where it is already playing, the live preview turns into the exact one under the ear.
      if (!inside(position(), range)) {
        setLoop(range);
        seek(range.startSec, current.current);
      }
      if (state !== "playing") play(current.current);
    },
    [position, seek, setLoop, play, state],
  );
  useEffect(() => {
    starter.current = start;
  }, [start]);
  // Old: it does not come back by itself in the middle of something else.
  if (wantsExact && !ready) setWantsExact(false);

  const transport = useMemo<Transport>(
    () => ({
      duration,
      watch,
      seek: (sec) => {
        const at = Math.min(duration, sec);
        const range = ready && rangeOf(ready);
        const exact = range !== null && inside(at, range);
        setWantsExact(exact);
        setLoop(exact ? range : null);
        seek(at, current.current);
      },
    }),
    [duration, watch, ready, setLoop, seek],
  );

  // Leaving takes the render with it; the player and its context go by themselves.
  useEffect(
    () => () => {
      cancelExact();
    },
    [cancelExact],
  );

  const running = job.state.kind === "running" ? job.state : null;
  const exact: ExactState = running
    ? { kind: "making", pct: running.pct }
    : !made
      ? { kind: "none" }
      : { kind: ready ? "ready" : "old", preview: made.preview };
  const exactIsMarked =
    made !== null && Math.abs(made.preview.startSec - startSec) < 0.001;

  return {
    doc,
    edit,
    store: documents,
    tracks: doc && rows ? tracks : null,
    state,
    loading: tracks.length > 0 && loaded !== wanted,
    error:
      docError ??
      rowsError ??
      layers.error ??
      [...layers.loopErrors.values()][0] ??
      duck.error ??
      busError ??
      playback.error,
    retry: () => {
      setBusError(null);
      reload();
      retryRows();
      if (current.current.length > 0) void sync(current.current, []);
    },
    transport,
    toggle: () => {
      if (state === "playing") pause();
      else if (current.current.length > 0) play(current.current);
    },
    stop: () => {
      // Back to the start of the song, which is not in the exact preview.
      setWantsExact(false);
      stop();
    },
    compare,
    setCompare,
    heard,
    loudness: measured === null ? "about" : "same",
    marker,
    setMarker: setMarked,
    exact,
    exactIsMarked,
    exactError: job.state.kind === "failed" ? job.state.error : null,
    makeExact: () => {
      job.start(marker, (preview, started) => {
        const of = soundOf(started, started.master ?? NEVER_MASTERED);
        setMade({
          preview,
          sound: of,
          mix: soundOf(started, NEVER_MASTERED),
        });
        // Changed meanwhile: it is old, and an undo must not start it.
        const { doc: now } = documents.snapshot();
        if (!now || soundOf(now, now.master ?? NEVER_MASTERED) !== of) return;
        // The same 30 seconds of the same song: the player has the file already.
        if (preview.path === sounding) starter.current(preview);
        else fresh.current = preview;
      });
    },
    cancelExact,
    playExact: () => {
      if (ready) start(ready);
    },
    watchLevel,
  };
}
