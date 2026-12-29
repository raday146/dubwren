/**
 * A project's Mix screen (SPEC §5.2, §5.3): transport (in the song's header), timeline and channel
 * strips over the `ProjectDocument`. Every setting is read from the document and written back to it, so what is
 * heard, what is saved and what `⌘Z` restores are one thing.
 */

import { convertFileSrc } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { ProjectDocument, Track } from "../../../contracts/src/project";
import ErrorNotice from "../ErrorNotice";
import { useTransportKeys } from "../keys";
import { PlayAndStop, Position } from "../prep/PrepTracks";
import type { PrepTrack } from "../prep/types";
import type { PlayableStem, Rack } from "../stemPlayer";
import { usePlayback, type Transport } from "../usePlayback";
import type { DocumentStore } from "../documentStore";
import { useProjectDocument } from "../useProjectDocument";
import {
  GridLines,
  GridPicker,
  LoudnessLane,
  SectionStrip,
  LaneSwitch,
} from "./Arrangement";
import type { BufferCache } from "./bufferCache";
import { gridLines } from "./grid";
import { buildMixGraph, type MixGraph } from "./graph";
import { buildMonitor, type Monitor } from "./monitor";
import { MonitorBadge, useMonitorKeys } from "./MonitorPanel";
import { getMonitor, useMonitor } from "./monitorPreference";
import { clampTrack, matchGain, muteClicked, soloClicked } from "./rules";
import { useLoudnessCurve } from "./useLoudnessCurve";
import type { AB } from "../loop/DrumLoopSlot";
import {
  abValue,
  findLoop,
  listenTo,
  moveLoop,
  type Side,
} from "../loop/drumLoop";
import { useDrumLoop } from "../loop/useDrumLoop";
import { pointer, touch, type MatchResult } from "./busEdits";
import HybridBusPanel from "./HybridBusPanel";
import { dropOffset } from "./layers";
import {
  AddSound,
  LoopRow,
  SoundRow,
  StemRow,
  type LayerActions,
} from "./Rows";
import { ChannelStrip, Output } from "./Strips";
import Timeline, { FirstBeatNudge } from "./Timeline";
import { useLayers } from "./useLayers";
import { useBusJob } from "./useBusJob";
import {
  mixTracks,
  playableStems,
  songSeconds,
  type MixTrack,
} from "./playable";
import { useCoreTracks } from "./useCoreTracks";
import { useLayerDrop } from "./useLayerDrop";
import { useDuckControl } from "./useDuckControl";
import { useSections } from "./useSections";

export type { MixTrack };

const LOOP_WAITS = "The loop can be changed when Match to song is done.";

type MixRack = Rack & Pick<MixGraph, "update"> & { monitor: Monitor };

function buildRack(
  ctx: AudioContext,
  onBusError: (message: string) => void,
  onBusReady: () => void,
): MixRack {
  const graph = buildMixGraph(ctx, [], null, onBusError, onBusReady);
  // The monitor section is the last thing before the speakers; the meters, taps on `master`,
  // read the program before it (§4.7.6).
  graph.master.disconnect(ctx.destination);
  const monitor = buildMonitor(
    ctx,
    graph.master,
    ctx.destination,
    getMonitor(),
  );
  return {
    ...graph,
    monitor,
    // Two taps on the program: one meters the level, the other the correlation.
    buses: [
      ["master", graph.master],
      ["correlation", graph.master],
    ],
  };
}

export default function Mix({
  projectId,
  coreWrites,
  store,
  audio,
  onVariants,
  header,
}: {
  projectId: string;
  /** The project's document, kept by the parent: the history outlives this screen. */
  store?: DocumentStore;
  /** The project's decoded audio, shared with Split; without it, Mix has its own. */
  audio?: BufferCache;
  /** Goes up whenever something outside this screen had the core write the document. */
  coreWrites: number;
  /** Told which file each stem track plays, for the Split screen's rows. */
  onVariants?: (variants: Record<string, Track["variant"]>) => void;
  /** Where the song's header takes the transport; `null` until it is there. */
  header?: HTMLElement | null;
}): React.JSX.Element {
  const {
    doc,
    error,
    edit,
    reload,
    store: documents,
  } = useProjectDocument(projectId, store);
  const [bytes, setBytes] = useState(0);
  /** A part of the Hybrid Bus that cannot sound (§5.5): shown, never played on unseen. */
  const [busError, setBusError] = useState<string | null>(null);
  const playback = usePlayback(
    {
      rack: (ctx, onBusReady) => buildRack(ctx, setBusError, onBusReady),
      onBytes: setBytes,
    },
    audio,
  );
  const { connect, sync, watch, watchLevel, seek, play, pause } = playback;

  const { rows, rowsError, retryRows } = useCoreTracks(
    projectId,
    coreWrites,
    reload,
  );

  const layers = useLayers(projectId, doc, edit);
  const duck = useDuckControl(doc);
  // The match and the slot's commands both write the document, so they wait for each other.
  const match = useBusJob<MatchResult>(
    "hybrid_auto_match",
    projectId,
    documents,
  );
  const loopCommands = useDrumLoop(
    projectId,
    documents,
    match.state.kind === "running" ? LOOP_WAITS : null,
  );
  // The Drum Loop slot (§4.8.14): `Guide | Loop` is a listening switch. It moves the two tracks'
  // gates and nothing in the document, so it is no undo step and the render is not touched. It is
  // kept for the loop it was chosen for and lasts until the screen is opened again.
  const loopTrack = findLoop(doc);
  const loopGuide = doc?.tracks.find(
    (t) => t.id === loopTrack?.drumLoop?.guideTrackId,
  );
  const [chosen, setChosen] = useState<{ loopId: string; side: Side } | null>(
    null,
  );
  const side = chosen?.loopId === loopTrack?.id ? (chosen?.side ?? null) : null;
  const gated = useMemo(
    () =>
      doc && side && loopTrack && loopGuide
        ? listenTo(doc.tracks, loopGuide.id, loopTrack.id, side)
        : doc?.tracks,
    [doc, side, loopTrack, loopGuide],
  );

  const tracks = useMemo(
    () =>
      doc && gated && rows ? mixTracks(doc, gated, rows, layers.files) : [],
    [doc, gated, rows, layers.files],
  );
  const stemTracks = tracks.filter(
    (t): t is MixTrack & { row: PrepTrack } => t.row !== null,
  );
  const loopOnTimeline = tracks.find((t) => t.id === loopTrack?.id) ?? null;
  const sounds = tracks.filter((t) => t.row === null && t !== loopOnTimeline);

  // The graph follows the document, and what is listened to.
  useEffect(() => {
    if (doc && gated) (connect() as MixRack).update(gated, doc.hybridBus);
  }, [doc, gated, connect]);

  // Listening only: the mode is an app preference, and nothing here touches the document.
  const monitor = useMonitor();
  useEffect(() => {
    (connect() as MixRack).monitor.set(monitor);
  }, [monitor, connect]);
  useMonitorKeys();

  useEffect(() => {
    if (!doc) return;
    onVariants?.(Object.fromEntries(doc.tracks.map((t) => [t.id, t.variant])));
  }, [doc, onVariants]);

  // `⌥` A/B: these play at the quieter file's loudness until `⌥` is let go (§4.8.8).
  const [matched, setMatched] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const off = (event: Event): void => {
      if (event instanceof KeyboardEvent && event.key !== "Alt") return;
      setMatched((now) => (now.size ? new Set() : now));
    };
    window.addEventListener("keyup", off);
    window.addEventListener("blur", off);
    return () => {
      window.removeEventListener("keyup", off);
      window.removeEventListener("blur", off);
    };
  }, []);

  const duration = useMemo(() => songSeconds(tracks), [tracks]);
  const stems = playableStems(tracks, duration, {
    loops: layers.loops,
    bus: doc?.hybridBus,
    control: duck.control,
    level: ({ id, row, settings }) =>
      row && matched.has(id) ? matchGain(row.lufsI, settings.variant) : 1,
  });
  /** The files a Raw/Prep switch would ask for. */
  const spare = stemTracks.flatMap(({ row, file }) => {
    const other = file === row.raw ? row.prepped : row.raw;
    return other ? [convertFileSrc(other.wav)] : [];
  });
  const current = useRef(stems);
  const wanted = JSON.stringify([stems, spare]);
  const [loaded, setLoaded] = useState("");
  useEffect(() => {
    const [next, ahead] = JSON.parse(wanted) as [PlayableStem[], string[]];
    current.current = next;
    if (next.length === 0) return;
    void sync(next, ahead).then(() => {
      setLoaded(wanted);
    });
  }, [wanted, sync]);
  const loading = tracks.length > 0 && loaded !== wanted;

  // What a dropped or dragged layer snaps to (§4.4.4); the first-beat marker is the grid's origin.
  const [snap, setSnap] = useState(false);
  const bpm = doc?.bpm.value ?? null;
  const firstBeatSec = doc?.bpm.firstBeatSec ?? 0;
  const { setLoop } = playback;
  const sections = useSections({
    doc,
    edit,
    duration,
    snap,
    playhead: () => {
      let at = 0;
      watch((seconds) => {
        at = seconds;
      })();
      return at;
    },
    setLoop,
    seekTo: (sec) => {
      seek(sec, current.current);
    },
  });
  const { seeked } = sections;
  const transport = useMemo<Transport>(
    () => ({
      duration,
      watch,
      // Exactly where clicked: Snap is for dragging sections and layers.
      seek: (seconds) => {
        // A click outside the looped section ends the loop.
        seeked(seconds);
        seek(Math.min(duration, seconds), current.current);
      },
    }),
    [duration, watch, seek, seeked],
  );

  const editTrack = (
    id: string,
    patch: Partial<Track>,
    gesture?: string,
  ): void => {
    edit((d) => {
      const next = {
        ...d,
        tracks: d.tracks.map((t) => {
          if (t.id !== id) return t;
          const edited = clampTrack({ ...t, ...patch });
          return patch.offsetSec === undefined
            ? edited
            : moveLoop(edited, patch.offsetSec);
        }),
      };
      // Where the key track sits is one of Auto-Match's values: now it is the user's (§4.8.13).
      return patch.offsetSec !== undefined && d.hybridBus?.keyTrackId === id
        ? touch(next, [pointer("tracks", id, "offsetSec")])
        : next;
    }, gesture);
  };
  // A Mute or Solo of the guide or the loop is the user's own say: the document is heard again.
  const ownSay = (id: string): void => {
    if (id === loopTrack?.id || id === loopGuide?.id) setChosen(null);
  };
  const solo = (id: string, additive: boolean): void => {
    ownSay(id);
    edit((d) => ({ ...d, tracks: soloClicked(d.tracks, id, additive) }));
  };
  const mute = (id: string): void => {
    ownSay(id);
    edit((d) => ({ ...d, tracks: muteClicked(d.tracks, id) }));
  };
  const setVariant = (id: string, to: Track["variant"], alt: boolean): void => {
    if (alt) setMatched((now) => new Set(now).add(id));
    editTrack(id, { variant: to });
  };
  const firstBeat = (sec: number, gesture?: string): void => {
    edit((d) => ({ ...d, bpm: { ...d.bpm, firstBeatSec: sec } }), gesture);
  };
  const setView = (view: ProjectDocument["view"]): void => {
    edit((d) => ({ ...d, view }));
  };

  const loopAB: AB | null =
    loopTrack && loopGuide
      ? {
          value: side ?? abValue(loopGuide.mute, loopTrack.mute),
          set: (next) => {
            setChosen({ loopId: loopTrack.id, side: next });
          },
        }
      : null;

  const view = doc?.view;
  const showLane = view?.showLoudnessLane ?? false;
  const { curve, error: curveError } = useLoudnessCurve(projectId, showLane);
  const lines = useMemo(
    () =>
      view ? gridLines(view.grid, { value: bpm, firstBeatSec }, duration) : [],
    [view, bpm, firstBeatSec, duration],
  );

  // Layers (§4.4.4): dropped on the timeline, snapped if Snap is on, or imported at the start.
  const beatGrid = snap ? { value: bpm, firstBeatSec } : null;
  const audioColumn = useRef<HTMLDivElement>(null);
  const timeline = useRef<HTMLDivElement>(null);
  const dropLayer = (path: string, x: number): void => {
    const box = audioColumn.current?.getBoundingClientRect();
    if (!box || duration === 0) return;
    void layers.add(path, dropOffset(x, box, duration, beatGrid));
  };
  const draggingOver = useLayerDrop(timeline, dropLayer);
  const importLayer = (): void => {
    // Unfiltered, as a drop is: the engine decides what it can read.
    open()
      .then((path) => {
        if (path !== null) void layers.add(path, 0);
      })
      .catch((err: unknown) => {
        console.warn("The file dialog failed:", err);
      });
  };
  const moveLayer = (id: string, sec: number, gesture?: string): void => {
    editTrack(id, { offsetSec: sec }, gesture);
  };

  const playing = playback.state === "playing";
  const toggle = (): void => {
    if (playing) pause();
    else if (current.current.length > 0) play(current.current);
  };
  const rewind = (): void => {
    seek(0, current.current);
  };
  useTransportKeys({
    active: true,
    toggle,
    rewind,
    mute,
    solo: (id) => {
      solo(id, false);
    },
  });

  const failed =
    error ??
    rowsError ??
    playback.error ??
    layers.error ??
    duck.error ??
    busError;

  const actions: LayerActions = {
    transport,
    snap: beatGrid,
    onSolo: solo,
    onMute: mute,
    onOffset: moveLayer,
    onEdit: editTrack,
  };
  // Under Old drums, as on Split; a loop whose guide is gone stands after the stems.
  const guideRow = stemTracks.find((t) => t.row.role === "guide");
  const loopRow = doc && (loopTrack || guideRow) && (
    <LoopRow
      projectId={projectId}
      doc={doc}
      track={loopOnTimeline}
      commands={loopCommands}
      loopError={loopTrack ? layers.loopErrors.get(loopTrack.id) : undefined}
      periodSec={
        loopTrack ? (layers.loops.get(loopTrack.id)?.periodSec ?? null) : null
      }
      ab={loopAB}
      {...actions}
    />
  );
  const bar = (
    <div className="transport">
      <PlayAndStop playback={playback} onToggle={toggle} />
      {loading && (
        <span role="status" className="loading-audio">
          Loading audio…
        </span>
      )}
      <Position transport={transport} />
      <MonitorBadge />
    </div>
  );

  return (
    <main className="mix">
      {failed && (
        <ErrorNotice
          message={failed}
          action={{
            label: "Try again",
            run: () => {
              setBusError(null);
              reload();
              retryRows();
              if (current.current.length) {
                void sync(current.current, spare);
              }
            },
          }}
          report={{ projectId, error: failed }}
        />
      )}
      {!doc || !rows ? (
        !failed && <p>Opening the mix…</p>
      ) : tracks.length === 0 ? (
        <p>No stems yet. Separate the track on Split first.</p>
      ) : (
        <>
          {header === undefined ? bar : header && createPortal(bar, header)}
          <div
            role="group"
            aria-label="Timeline tools"
            className="timeline-tools"
          >
            <button
              type="button"
              aria-label="Return to start"
              aria-keyshortcuts="Enter"
              title="Return to start"
              onClick={rewind}
            >
              ⏮
            </button>
            <FirstBeatNudge
              sec={firstBeatSec}
              duration={duration}
              onMove={firstBeat}
            />
            {view && <GridPicker view={view} onChange={setView} />}
            <button
              type="button"
              aria-pressed={snap}
              title="Snap dragged sections and layers to the beat grid"
              onClick={() => {
                setSnap((on) => !on);
              }}
            >
              Snap
            </button>
            {view && <LaneSwitch view={view} onChange={setView} />}
          </div>
          <div ref={timeline} className="timeline-drop">
            <Timeline
              duration={duration}
              firstBeatSec={firstBeatSec}
              onFirstBeat={firstBeat}
              audioColumnRef={audioColumn}
              grid={<GridLines lines={lines} duration={duration} />}
              sections={
                <SectionStrip
                  ranges={sections.ranges}
                  duration={duration}
                  curve={showLane ? curve : null}
                  selected={sections.selected}
                  onSelect={sections.select}
                  onMove={sections.drag}
                  onNudge={sections.nudge}
                  onRemove={sections.remove}
                  onRename={sections.rename}
                />
              }
              lane={
                showLane && (
                  <LoudnessLane
                    curve={curve}
                    error={curveError}
                    duration={duration}
                  />
                )
              }
            >
              <ul className="stems timeline-rows" aria-label="Timeline tracks">
                {stemTracks.map((track) => (
                  <Fragment key={track.id}>
                    <StemRow track={track} {...actions} />
                    {track === guideRow && loopRow}
                  </Fragment>
                ))}
                {!guideRow && loopRow}
                {sounds.map((track) => (
                  <SoundRow
                    key={track.id}
                    track={track}
                    loopError={layers.loopErrors.get(track.id)}
                    projectBpm={bpm}
                    {...actions}
                  />
                ))}
              </ul>
              <AddSound over={draggingOver} onAdd={importLayer} />
            </Timeline>
          </div>
          <div className="mix-bottom">
            {(loopTrack || doc.hybridBus) && (
              <HybridBusPanel
                projectId={projectId}
                doc={doc}
                store={documents}
                tracks={tracks}
                loop={loopCommands}
                match={match}
                edit={edit}
              />
            )}
            <section aria-label="Mixer" className="mixer">
              <div role="group" aria-label="Channel strips" className="strips">
                {/* Old drums, which is there to align against, goes last. */}
                {[
                  ...tracks.filter((t) => t !== guideRow),
                  ...(guideRow ? [guideRow] : []),
                ].map((track) => (
                  <ChannelStrip
                    key={track.id}
                    track={track}
                    watchLevel={watchLevel}
                    onEdit={editTrack}
                    onVariant={setVariant}
                  />
                ))}
              </div>
              <Output watchLevel={watchLevel} />
            </section>
          </div>
        </>
      )}
      {import.meta.env.DEV && (
        <footer className="status-bar">
          <span className="num">
            Memory: {String(Math.round(bytes / 1e6))} MB
          </span>
        </footer>
      )}
    </main>
  );
}
