/**
 * The rows of the Mix timeline (SPEC §5.3), as Split's rows look: the stems, New drums under Old
 * drums, and the added sounds, each layer's file as a clip at its offset.
 */

import { useId, useRef } from "react";

import type { ProjectDocument, Track } from "../../../contracts/src/project";
import { AdjustButton, useAdjust } from "../loop/Adjust";
import { DrumLoopSlotView, type AB } from "../loop/DrumLoopSlot";
import { EmptyMore, loopTempo, useLoopRow } from "../loop/NewDrumsRow";
import type { DrumLoopCommands } from "../loop/useDrumLoop";
import { noteOf } from "../prep/PrepTracks";
import type { Transport } from "../usePlayback";
import { Waveform } from "../Waveform";
import { WORDS } from "../words";
import LayerControls, { tempoWarning } from "./LayerControls";
import { dropOffset } from "./layers";
import { clamp, fileSeconds } from "./rules";
import type { MixTrack } from "./Mix";
import { tip } from "../tips";

/** What a dragged clip snaps to. */
export interface BeatGrid {
  value: number | null;
  firstBeatSec: number;
}

let drags = 0;

/** The clip's handle: drag it along the timeline, or step it by a millisecond with the arrows. */
function Grip({
  track,
  songSec,
  snap,
  onMove,
}: {
  track: MixTrack;
  songSec: number;
  snap: BeatGrid | null;
  onMove: (sec: number, gesture?: string) => void;
}): React.JSX.Element {
  const drag = useRef<{ gesture: string; grab: number } | null>(null);
  const { offsetSec } = track.settings;
  return (
    <div
      role="slider"
      tabIndex={0}
      className="layer-grip"
      aria-label={`${track.name} offset`}
      aria-valuemin={0}
      aria-valuemax={songSec}
      aria-valuenow={offsetSec}
      aria-valuetext={`${offsetSec.toFixed(3)} s`}
      onClick={(event) => {
        // A grab is not a seek.
        event.stopPropagation();
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.focus({ preventScroll: true });
        event.currentTarget.setPointerCapture?.(event.pointerId);
        const lane = event.currentTarget.closest(".row-wave");
        const box = lane?.getBoundingClientRect();
        if (!box) return;
        const at = ((event.clientX - box.left) / box.width) * songSec;
        drag.current = {
          gesture: `layer-offset:${String(++drags)}`,
          grab: at - offsetSec,
        };
      }}
      onPointerMove={(event) => {
        const lane = event.currentTarget.closest(".row-wave");
        const box = lane?.getBoundingClientRect();
        if (!drag.current || !box) return;
        const { grab, gesture } = drag.current;
        // The clip's own left edge is what lands on the grid, wherever it was held.
        const x = event.clientX - (grab / songSec) * box.width;
        onMove(dropOffset(x, box, songSec, snap), gesture);
      }}
      onPointerUp={() => {
        drag.current = null;
      }}
      onPointerCancel={() => {
        drag.current = null;
      }}
      onKeyDown={(event) => {
        const ms = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
        if (!ms || event.metaKey || event.ctrlKey || event.altKey) return;
        event.preventDefault();
        onMove(clamp(offsetSec + ms / 1000, { min: 0, max: songSec }));
      }}
    />
  );
}

/** What every row does with its track. */
export interface RowActions {
  transport: Transport;
  onSolo: (id: string, additive: boolean) => void;
  onMute: (id: string) => void;
}

/** What a layer's row does besides. */
export interface LayerActions extends RowActions {
  /** The tempo to snap a dragged clip to; `null` while Snap is off. */
  snap: BeatGrid | null;
  onOffset: (id: string, sec: number, gesture?: string) => void;
  onEdit: (id: string, patch: Partial<Track>, gesture?: string) => void;
}

function MuteSolo({
  settings: { id, mute, solo },
  name,
  onSolo,
  onMute,
}: Pick<RowActions, "onSolo" | "onMute"> & {
  settings: Track;
  name: string;
}): React.JSX.Element {
  return (
    <span className="mute-solo">
      <button
        type="button"
        className="mute"
        aria-label={`Mute ${name}`}
        aria-pressed={mute}
        {...tip("mute")}
        onClick={() => {
          onMute(id);
        }}
      >
        M
      </button>
      <button
        type="button"
        className="solo"
        aria-label={`Solo ${name}`}
        aria-pressed={solo}
        {...tip("solo")}
        onClick={(event) => {
          onSolo(id, event.metaKey);
        }}
      >
        S
      </button>
    </span>
  );
}

/** A row that `M` and `S` act on. */
function TrackRow({
  id,
  name,
  stem,
  silenced,
  children,
}: {
  id: string;
  name: string;
  stem: string;
  silenced: MixTrack["silenced"];
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <li
      className="timeline-row"
      aria-label={`${name} timeline row`}
      aria-keyshortcuts="M S"
      data-track={id}
      data-stem={stem}
      data-silent={silenced ?? undefined}
      tabIndex={0}
      // WebKit focuses nothing on a click of a button, so the row takes the focus itself, but
      // not from its own fields and sliders, nor from the controls under it.
      onClick={(event) => {
        const own = (event.target as Element).closest(
          '[role="slider"], input, .row-more',
        );
        if (event.detail > 0 && !own) {
          event.currentTarget.focus({ preventScroll: true });
        }
      }}
    >
      {children}
    </li>
  );
}

function RowHead({
  name,
  note,
  adjust,
  children,
}: {
  name: string;
  note: string | null;
  /** The row's "Adjust". */
  adjust?: React.ReactNode;
  /** Mute and Solo. */
  children?: React.ReactNode;
}): React.JSX.Element {
  return (
    <div className="row-head">
      <div className="row-name">
        <strong title={name}>{name}</strong>
        {note && <small title={note}>{note}</small>}
        {adjust}
      </div>
      {children}
    </div>
  );
}

export function StemRow({
  track,
  transport,
  onSolo,
  onMute,
}: RowActions & { track: MixTrack }): React.JSX.Element {
  const { id, name, settings, row, silenced } = track;
  return (
    <TrackRow id={id} name={name} stem={track.stem} silenced={silenced}>
      <RowHead
        name={name}
        note={noteOf({ id, label: row?.label ?? null }, silenced)}
      >
        <MuteSolo
          settings={settings}
          name={name}
          onSolo={onSolo}
          onMute={onMute}
        />
      </RowHead>
      <div className="row-wave">
        <Waveform track={track.file} name={name} transport={transport} />
      </div>
    </TrackRow>
  );
}

/**
 * What a looping layer plays after its clip, to the end of the song: all repeats in one canvas. It
 * is as long wherever the clip lies, so that a drag only moves it, and the row cuts off the rest.
 */
function Repeats({
  track: { name, file, settings },
  transport,
}: {
  track: MixTrack;
  transport: Transport;
}): React.JSX.Element | null {
  const song = transport.duration;
  const fileSec = fileSeconds(file);
  const { startSec = 0, endSec = fileSec } = settings.loop;
  const periodSec = Math.min(endSec, fileSec) - startSec;
  const offsetSec = settings.offsetSec + fileSec;
  if (periodSec <= 0 || offsetSec >= song) return null;
  const lengthSec = song - fileSec;
  return (
    <div
      className="loop-repeats"
      style={{
        left: `${String((offsetSec / song) * 100)}%`,
        width: `${String((lengthSec / song) * 100)}%`,
      }}
    >
      <Waveform
        track={file}
        name={`${name} repeats`}
        transport={transport}
        span={{
          offsetSec,
          lengthSec,
          loop: { fromSec: fileSec, startSec, periodSec },
        }}
      />
    </div>
  );
}

/** A layer's file where it lies on the timeline, with the grip that moves it. */
function Clip({
  track,
  loopError,
  transport,
  snap,
  onOffset,
}: Pick<LayerActions, "transport" | "snap" | "onOffset"> & {
  track: MixTrack;
  /** Why its loop could not be built: then it does not play. */
  loopError: string | undefined;
}): React.JSX.Element {
  const song = transport.duration;
  const { offsetSec, loop } = track.settings;
  const lengthSec = fileSeconds(track.file);
  return (
    <div className="row-wave layer-wave">
      <div
        className="layer-clip"
        style={{
          left: `${String((offsetSec / song) * 100)}%`,
          width: `${String((lengthSec / song) * 100)}%`,
        }}
      >
        <Grip
          track={track}
          songSec={song}
          snap={snap}
          onMove={(sec, gesture) => {
            onOffset(track.id, sec, gesture);
          }}
        />
        {loop.enabled && (
          <span className="loop-badge" role="img" aria-label="Loops">
            ⟳
          </span>
        )}
        <Waveform
          track={track.file}
          name={track.name}
          transport={transport}
          span={{ offsetSec, lengthSec }}
        />
      </div>
      {loop.enabled && loopError === undefined && (
        <Repeats track={track} transport={transport} />
      )}
    </div>
  );
}

const SILENT = { solo: "Silenced by solo", mute: "Muted" } as const;

/** An added sound (§4.4.4). */
export function SoundRow({
  track,
  loopError,
  projectBpm,
  ...actions
}: LayerActions & {
  track: MixTrack;
  loopError: string | undefined;
  projectBpm: number | null;
}): React.JSX.Element {
  const { id, name, settings, silenced } = track;
  const panel = useId();
  const warning = tempoWarning(name, projectBpm);
  const { open, toggle } = useAdjust(loopError ?? warning);
  return (
    <TrackRow id={id} name={name} stem="aux" silenced={silenced}>
      <RowHead
        name={name}
        note={silenced ? SILENT[silenced] : WORDS.aux}
        adjust={
          <AdjustButton
            name={name}
            open={open}
            panel={panel}
            onToggle={toggle}
          />
        }
      >
        <MuteSolo settings={settings} name={name} {...actions} />
      </RowHead>
      <Clip track={track} loopError={loopError} {...actions} />
      {open && (
        <div
          id={panel}
          role="group"
          aria-label={`${name} controls`}
          className="row-more"
        >
          <LayerControls
            settings={settings}
            name={name}
            lengthSec={fileSeconds(track.file)}
            songSec={actions.transport.duration}
            loopError={loopError}
            warning={warning}
            onEdit={actions.onEdit}
          />
        </div>
      )}
    </TrackRow>
  );
}

const BUSY = { loading: "Loading…", aligning: "Aligning…" } as const;

/** New drums (§4.8.14), under Old drums: the loop's clip, and all of its controls behind "Adjust". */
export function LoopRow({
  projectId,
  doc,
  track,
  commands,
  loopError,
  periodSec,
  ab,
  ...actions
}: LayerActions & {
  projectId: string;
  doc: ProjectDocument;
  /** The loop as the timeline has it; `null` while its file is not read. */
  track: MixTrack | null;
  commands: DrumLoopCommands;
  loopError: string | undefined;
  /** The seam-treated loop's period, once it is built. */
  periodSec: number | null;
  ab: AB | null;
}): React.JSX.Element {
  const name = WORDS.drumLoop;
  const panel = useId();
  const loop = useLoopRow(doc, commands, loopError);
  const { job } = commands;
  const projectBpm = doc.bpm.value;
  if (!loop.track) {
    const tempo = loopTempo(projectBpm);
    return (
      <li
        className="timeline-row"
        aria-label={`${name} timeline row`}
        data-stem="aux"
      >
        <RowHead name={name} note={job ? BUSY[job] : "Nothing here yet"} />
        <div className="loop-empty">
          <span>
            Your drum loop goes here.{tempo && ` It should be ${tempo}.`}
          </span>
          <button type="button" disabled={job !== null} onClick={commands.load}>
            Choose a file
          </button>
        </div>
        <EmptyMore projectId={projectId} commands={commands} />
      </li>
    );
  }
  const settings = loop.track;
  const silenced = track?.silenced ?? null;
  // `Guide | Loop` silences the loop without its Mute (§4.8.14).
  const silent =
    silenced === "mute" && !settings.mute
      ? "Silent, Guide is on"
      : silenced && SILENT[silenced];
  return (
    <TrackRow id={settings.id} name={name} stem="aux" silenced={silenced}>
      <RowHead
        name={name}
        note={job ? BUSY[job] : (silent ?? settings.name)}
        adjust={
          <AdjustButton
            name={name}
            open={loop.open}
            panel={panel}
            onToggle={loop.toggle}
          />
        }
      >
        <MuteSolo settings={settings} name={name} {...actions} />
      </RowHead>
      {track ? (
        <Clip track={track} loopError={loopError} {...actions} />
      ) : (
        <div />
      )}
      {loop.open && (
        <div id={panel} className="row-more">
          <DrumLoopSlotView
            projectId={projectId}
            doc={doc}
            commands={commands}
            file={track?.file ?? null}
            periodSec={periodSec}
            transport={actions.transport}
            ab={ab}
          />
          <LayerControls
            settings={settings}
            name={name}
            lengthSec={track && fileSeconds(track.file)}
            songSec={actions.transport.duration}
            loopError={loopError}
            warning={tempoWarning(settings.name, projectBpm)}
            onEdit={actions.onEdit}
          />
        </div>
      )}
    </TrackRow>
  );
}

export function AddSound({
  over,
  onAdd,
}: {
  /** A file is being dragged over the timeline. */
  over: boolean;
  onAdd: () => void;
}): React.JSX.Element {
  return (
    <div className="add-sound" data-over={over || undefined}>
      <button type="button" onClick={onAdd}>
        + Add a sound (rain, vinyl, room)
      </button>
      <span>or drop a file anywhere on the timeline</span>
    </div>
  );
}
