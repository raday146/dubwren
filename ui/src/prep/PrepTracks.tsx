import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { Fragment, useEffect, useId, useMemo, useRef, useState } from "react";

import ErrorNotice from "../ErrorNotice";
import { useTransportKeys } from "../keys";
import { formatDuration, stemLabel } from "../format";
import { trackName, WORDS } from "../words";
import LevelMeter from "./LevelMeter";
import { Waveform } from "../Waveform";
import { usePlayback, type Playback, type Transport } from "../usePlayback";
import type { BufferCache } from "../mix/bufferCache";
import type { PrepTrack } from "./types";
import { silencedBy, type PlayableStem } from "../stemPlayer";
import type { AB, SlotProps } from "../loop/DrumLoopSlot";
import NewDrumsRow from "../loop/NewDrumsRow";
import { abValue, type Side } from "../loop/drumLoop";
import { tip } from "../tips";

type Variant = PrepTrack["variant"];

function fileOf(track: PrepTrack, variant: Variant): PrepTrack["raw"] {
  return variant === "prepped" && track.prepped ? track.prepped : track.raw;
}

/** `Raw | Prep` for one track (SPEC §4.8.8): a choice of one, so radios, drawn as two halves. */
export function VariantToggle({
  track,
  variant,
  onChange,
  name = stemLabel(track.name),
}: {
  track: PrepTrack;
  variant: Variant;
  /** What a screen reader calls the track. */
  name?: string;
  /** `alt` is set when `⌥` was held on the click (the Mix screen's matched A/B). */
  onChange: (variant: Variant, alt: boolean) => void;
}): React.JSX.Element {
  const group = useId();
  const option = (value: Variant, label: string): React.JSX.Element => {
    const about = tip(value === "raw" ? "raw" : "prep");
    return (
      <label data-tip={about["data-tip"]}>
        <input
          aria-describedby={about["aria-describedby"]}
          type="radio"
          name={group}
          checked={variant === value}
          disabled={value === "prepped" && track.prepped === null}
          onChange={(event) => {
            // React reports a radio's change from its click, which knows the modifiers.
            onChange(value, (event.nativeEvent as MouseEvent).altKey === true);
          }}
        />
        {label}
      </label>
    );
  };
  return (
    <span role="radiogroup" aria-label={`${name} source`} className="segmented">
      {option("raw", "Raw")}
      {option("prepped", "Prep")}
    </span>
  );
}

/** "current / total", redrawn when the whole second changes. */
export function Position({
  transport,
}: {
  transport: Transport;
}): React.JSX.Element {
  const [seconds, setSeconds] = useState(0);
  useEffect(
    () =>
      transport.watch((at) => {
        setSeconds(Math.floor(Math.min(at, transport.duration)));
      }),
    [transport],
  );
  return (
    <span role="timer" aria-label="Position" className="num">
      {formatDuration(seconds)} / {formatDuration(transport.duration)}
    </span>
  );
}

/** Icons of the transport's two buttons, in `currentColor`. */
const ICONS = {
  Play: "M3 1l13 8-13 8z",
  Pause: "M3 1h4v16H3zM11 1h4v16h-4z",
  Stop: "M3 3h12v12H3z",
} as const;

function Icon({ name }: { name: keyof typeof ICONS }): React.JSX.Element {
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
      <path d={ICONS[name]} fill="currentColor" />
    </svg>
  );
}

/** Play, with a small Stop next to it (§5.3). */
export function PlayAndStop({
  playback,
  onToggle,
}: {
  playback: Pick<Playback, "state" | "stop">;
  onToggle: () => void;
}): React.JSX.Element {
  const playing = playback.state === "playing";
  return (
    <>
      <button
        type="button"
        className="play"
        aria-label={playing ? "Pause" : "Play"}
        aria-keyshortcuts="Space"
        onClick={onToggle}
      >
        <Icon name={playing ? "Pause" : "Play"} />
      </button>
      <button
        type="button"
        className="stop"
        aria-label="Stop"
        onClick={playback.stop}
        disabled={playback.state === "stopped"}
      >
        <Icon name="Stop" />
      </button>
    </>
  );
}

/** The line under a row's name: why it is silent, or else what it is. */
export function noteOf(
  track: Pick<PrepTrack, "id" | "label">,
  silenced: ReturnType<typeof silencedBy>,
): string | null {
  if (silenced === "solo") return "Silenced by solo";
  if (track.label) return silenced ? "Guide, silent" : "Guide";
  if (silenced) return "Muted";
  return track.id === "no_drums" ? "Bass, vocals and the rest" : null;
}

function Row({
  track,
  variant,
  muted,
  silenced,
  playback,
  transport,
  onVariant,
  onSolo,
  onMute,
}: {
  track: PrepTrack;
  variant: Variant;
  muted: boolean;
  silenced: ReturnType<typeof silencedBy>;
  playback: Playback;
  transport: Transport;
  onVariant: (variant: Variant) => void;
  onSolo: (additive: boolean) => void;
  onMute: () => void;
}): React.JSX.Element {
  const file = fileOf(track, variant);
  const name = trackName(track.id);
  const note = noteOf(track, silenced);
  return (
    <li
      aria-label={name}
      data-stem={track.name}
      data-silent={silenced ?? undefined}
      data-track={track.id}
      tabIndex={0}
      aria-keyshortcuts="M S"
      // WebKit focuses nothing on a click of a button, so the row takes the focus itself.
      // `detail` is 0 for a button pressed from the keyboard, which keeps it.
      onClick={(event) => {
        if (event.detail > 0) {
          event.currentTarget.focus({ preventScroll: true });
        }
      }}
    >
      <div className="row-name">
        <strong>{name}</strong>
        {note &&
          (track.label ? (
            <small tabIndex={0} {...tip("old-drums")}>
              {note}
            </small>
          ) : (
            <small>{note}</small>
          ))}
      </div>
      <button
        type="button"
        className="mute"
        aria-label={`Mute ${name}`}
        aria-pressed={muted}
        title="Mute"
        onClick={onMute}
      >
        M
      </button>
      <button
        type="button"
        className="solo"
        aria-label={`Solo ${name}`}
        aria-pressed={playback.solos.has(track.id)}
        title="Solo (⌘ adds it to the others)"
        onClick={(event) => {
          onSolo(event.metaKey);
        }}
      >
        S
      </button>
      <VariantToggle
        track={track}
        variant={variant}
        name={name}
        onChange={onVariant}
      />
      <LevelMeter id={track.id} name={name} watch={playback.watchLevel} />
      <Waveform track={file} name={name} transport={transport} />
    </li>
  );
}

/** The New drums row (SPEC §4.8.14) as these rows carry it: one more stem, and a row of its own. */
export interface SplitLoop {
  /** The loop as a layer of the transport; `null` while there is no loop, or its file is not built. */
  stem: Omit<PlayableStem, "muted"> | null;
  /** Whether it starts muted (the document says so). */
  muted: boolean;
  /** What the row under Old drums shows (the A/B and the transport are these rows'). */
  slot: Omit<SlotProps, "ab" | "transport">;
}

/**
 * The stem tracks of a prep run: raw or prepped file per track, guides muted and labelled
 * (SPEC §4.8.8), on one transport with mute/solo gates (§4.4.3); the mixer (M2) does the rest.
 */
export default function PrepTracks({
  projectId,
  tracks,
  active = true,
  variants,
  loop,
  audio,
}: {
  projectId: string;
  tracks: PrepTrack[];
  /** The project's decoded audio, shared with Mix. */
  audio?: BufferCache;
  /** New drums, shown under the Old drums row. */
  loop?: SplitLoop;
  active?: boolean;
  /** Raw/Prep choices made on the Mix screen, by track id. */
  variants?: Record<string, Variant>;
}): React.JSX.Element {
  const playback = usePlayback(undefined, audio);
  const { stop, forget, seek, watch } = playback;
  // The rows as last rendered, for a seek that comes in through the transport.
  const stems = useRef<PlayableStem[]>([]);
  // Prep keeps the length (ADR 0015), so the raw files say how long the stems are.
  const duration = Math.max(
    0,
    ...tracks.map((t) => t.raw.frames / t.raw.sampleRate),
  );
  const transport = useMemo<Transport>(
    () => ({
      duration,
      watch,
      seek: (seconds) => {
        seek(seconds, stems.current);
      },
    }),
    [duration, watch, seek],
  );
  useEffect(() => {
    if (active) return;
    stop();
    // Another screen may need the memory these take (§4.4.1).
    forget();
  }, [active, stop, forget]);
  // The user's choices on top of what the core reports; reset when a new run replaces the rows.
  const [chosen, setChosen] = useState<Record<string, Variant>>({});
  // The Mix screen's choices, taken over whenever they change.
  const [mixed, setMixed] = useState(variants);
  if (variants !== mixed) {
    setMixed(variants);
    setChosen((c) => ({ ...c, ...variants }));
  }
  const [unmuted, setUnmuted] = useState<Record<string, boolean>>({});
  /** A refused Raw/Prep switch. */
  const [refused, setRefused] = useState<{
    message: string;
    retry: () => void;
  } | null>(null);

  const variantOf = (t: PrepTrack): Variant => chosen[t.id] ?? t.variant;
  const mutedFor = (id: string, base: boolean): boolean =>
    unmuted[id] === undefined ? base : !unmuted[id];
  const mutedOf = (t: PrepTrack): boolean => mutedFor(t.id, t.muted);

  const setMutedId = (id: string, muted: boolean): void => {
    playback.setMute(id, muted);
    setUnmuted((u) => ({ ...u, [id]: !muted }));
  };
  const setMuted = (track: PrepTrack, muted: boolean): void => {
    setMutedId(track.id, muted);
  };

  // A stem is never soloed and muted at once: each of these clears the other.
  const solo = (track: PrepTrack, additive: boolean): void => {
    if (mutedOf(track)) setMuted(track, false);
    playback.solo(track.id, additive);
  };
  const toggleMute = (track: PrepTrack): void => {
    setMuted(track, !mutedOf(track));
    if (playback.solos.has(track.id)) playback.solo(track.id, true);
  };

  const guide = tracks.find((t) => t.role === "guide");
  const layer = loop?.stem ?? null;
  const layerMuted = layer ? mutedFor(layer.name, loop?.muted ?? false) : false;

  const stemsWith = (variants: Record<string, Variant>): PlayableStem[] => [
    ...tracks.map((t) => ({
      name: t.id,
      url: convertFileSrc(fileOf(t, variants[t.id] ?? t.variant).wav),
      muted: mutedOf(t),
    })),
    ...(layer ? [{ ...layer, muted: layerMuted }] : []),
  ];

  // `Guide | Loop`: the two gates swap, and every source keeps playing, so the switch cannot
  // click or shift (§4.8.14).
  const ab: AB | null =
    guide && layer
      ? {
          value: abValue(mutedOf(guide), layerMuted),
          set: (side: Side) => {
            setMuted(guide, side === "loop");
            setMutedId(layer.name, side === "guide");
          },
        }
      : null;

  const choose = (track: PrepTrack, variant: Variant): void => {
    const before = variantOf(track);
    if (variant === before) return;
    setRefused(null);
    setChosen((c) => ({ ...c, [track.id]: variant }));
    invoke("prep_set_variant", { projectId, trackId: track.id, variant }).catch(
      (err: unknown) => {
        setChosen((c) => ({ ...c, [track.id]: before }));
        setRefused({
          message: String(err),
          retry: () => {
            choose(track, variant);
          },
        });
      },
    );
  };

  // Keeps a running transport on the rows as they are now: a Raw/Prep switch, or new stems
  // from a later stage of the run. It does nothing unless the files changed.
  useEffect(() => {
    stems.current = stemsWith(chosen);
    playback.replace(stems.current);
  });

  const playing = playback.state === "playing";
  const toggle = (): void => {
    if (playing) playback.pause();
    else playback.play(stemsWith(chosen));
  };
  useTransportKeys({
    active,
    toggle,
    rewind: () => {
      transport.seek(0);
    },
    mute: (id) => {
      const track = tracks.find((t) => t.id === id);
      if (track) toggleMute(track);
    },
    solo: (id) => {
      const track = tracks.find((t) => t.id === id);
      if (track) solo(track, false);
    },
  });
  const ids = new Set([
    ...tracks.map((t) => t.id),
    ...(layer ? [layer.name] : []),
  ]);
  const failed =
    refused ??
    (playback.error === null
      ? null
      : {
          message: playback.error,
          retry: () => {
            playback.play(stemsWith(chosen));
          },
        });

  return (
    <section aria-label="Stems">
      <div className="transport">
        <PlayAndStop playback={playback} onToggle={toggle} />
        <Position transport={transport} />
      </div>
      {failed && (
        <ErrorNotice
          message={failed.message}
          action={{ label: "Try again", run: failed.retry }}
          report={{ projectId, error: failed.message }}
        />
      )}
      <ul className="stems">
        {tracks.map((track) => (
          <Fragment key={track.id}>
            <Row
              track={track}
              variant={variantOf(track)}
              muted={mutedOf(track)}
              silenced={silencedBy(
                track.id,
                mutedOf(track),
                playback.solos,
                ids,
              )}
              playback={playback}
              transport={transport}
              onVariant={(variant) => {
                choose(track, variant);
              }}
              onSolo={(additive) => {
                solo(track, additive);
              }}
              onMute={() => {
                toggleMute(track);
              }}
            />
            {loop && track === guide && (
              <li className="drum-loop-row" aria-label={WORDS.drumLoop}>
                <NewDrumsRow {...loop.slot} ab={ab} transport={transport} />
              </li>
            )}
          </Fragment>
        ))}
      </ul>
    </section>
  );
}
