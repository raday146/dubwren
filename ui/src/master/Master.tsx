/**
 * A song's Master screen (SPEC §5.3): the sounds, the transport with the compare, the settings of
 * the mastering chain, and "Is it ready?". Everything it shows is read from the document, and only
 * a change by the user writes to it: a song that was never mastered stays so until then.
 */

import { useEffect, useId } from "react";

import type { MasterPresetId } from "../../../contracts/src/project";
import type { DocumentStore } from "../documentStore";
import ErrorNotice from "../ErrorNotice";
import { dialogOpen, letterOf, TEXT_FIELD, useTransportKeys } from "../keys";
import type { BufferCache } from "../mix/bufferCache";
import { useMonitorKeys } from "../mix/MonitorPanel";
import { setMonitor } from "../mix/monitorPreference";
import type { TrackFile } from "../prep/types";
import { RANK, usePrimary } from "../primary";
import type { Row } from "./checks";
import { stable } from "./level";
import Listen from "./Listen";
import { isChanged, isEarlier, NEVER_MASTERED, pick, reset } from "./presets";
import Ready from "./Ready";
import type { Change } from "./settings";
import Shape from "./Shape";
import { useChangedSince, type MixCheck } from "./useMixCheck";
import { useMasterPlayback, type MasterPlayback } from "./useMasterPlayback";
import { tip } from "../tips";

const SOUNDS: { id: MasterPresetId; name: string; text: string }[] = [
  {
    id: "safe",
    name: "Safe",
    text: "Clean and close to your mix, only louder and safer.",
  },
  {
    id: "warm",
    name: "Warm",
    text: "Rounder and thicker, like good analog gear.",
  },
  {
    id: "vintage",
    name: "Vintage",
    text: "Old tape: soft highs and a gentle wobble.",
  },
];

const nothing = (): void => undefined;

/** ⌘B makes the exact preview, or plays the one that is there (SPEC §5.5). */
function usePreviewKey({
  exact,
  exactIsMarked,
  makeExact,
  playExact,
}: MasterPlayback): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.repeat || !event.metaKey || letterOf(event) !== "b") return;
      if (event.ctrlKey || event.altKey || event.shiftKey) return;
      if (dialogOpen()) return;
      if (event.target instanceof Element && event.target.closest(TEXT_FIELD)) {
        return;
      }
      event.preventDefault();
      if (exact.kind === "making") return;
      if (exact.kind === "ready" && exactIsMarked) playExact();
      else makeExact();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  });
}

export default function Master({
  projectId,
  coreWrites,
  store,
  audio,
  waveform,
  check,
  onOpenMix,
  onContinue,
}: {
  projectId: string;
  /** See `Mix`. */
  coreWrites: number;
  store?: DocumentStore;
  audio?: BufferCache;
  /** The imported song's. */
  waveform: TrackFile | null;
  /** The song's, not this screen's: a check goes on, and its result stays, while Mix is open. */
  check: MixCheck;
  onOpenMix: () => void;
  /** Goes on to Export. */
  onContinue: () => void;
}): React.JSX.Element {
  const playback = useMasterPlayback({ projectId, coreWrites, store, audio });
  const { doc, tracks, transport, error, toggle } = playback;
  const changed = useChangedSince(check.last, doc);
  const sounds = useId();
  const title = useId();
  const primary = usePrimary(RANK.run);

  const edit = (change: Change, gesture?: string): void => {
    const now = playback.store.snapshot().doc?.master ?? NEVER_MASTERED;
    // A press at the end of a range is no step of the history.
    if (stable(change(now)) === stable(now)) return;
    playback.edit(
      (d) => ({ ...d, master: change(d.master ?? NEVER_MASTERED) }),
      gesture,
    );
  };

  useMonitorKeys();
  usePreviewKey(playback);
  useTransportKeys({
    active: true,
    toggle,
    rewind: () => {
      transport.seek(0);
    },
    mute: nothing,
    solo: nothing,
  });

  const act = ({ action, atSec }: Row): void => {
    if (action === "mix") {
      onOpenMix();
      return;
    }
    if (action === "mono") setMonitor({ mode: "mono" });
    playback.setCompare("mastered");
    if (atSec !== undefined) transport.seek(atSec);
    if (playback.state !== "playing") toggle();
  };

  const master = doc?.master ?? NEVER_MASTERED;
  const edited = isChanged(master);
  const earlier = isEarlier(master);
  return (
    <main className="master">
      {error && (
        <ErrorNotice
          message={error}
          action={{ label: "Try again", run: playback.retry }}
          report={{ projectId, error }}
        />
      )}
      {!doc || !tracks ? (
        !error && <p>Opening the song…</p>
      ) : doc.tracks.length === 0 ? (
        <p>No stems yet. Separate the track on Split first.</p>
      ) : (
        <>
          <section aria-labelledby={title} className="choose">
            <div className="choose-head">
              <h2 id={title}>How should the finished song sound?</h2>
              <span>You can switch any time. Your mix doesn't change.</span>
            </div>
            <div
              role="radiogroup"
              aria-label="Sound"
              className="preset-cards sounds"
            >
              {SOUNDS.map(({ id, name, text }) => (
                <div key={id} role="group" aria-label={name} className="card">
                  <label data-tip={id}>
                    <input
                      aria-describedby={`tip-${id}`}
                      type="radio"
                      name={sounds}
                      checked={master.presetId === id}
                      onChange={() => {
                        edit((m) => pick(id, m.loudnessTarget));
                      }}
                    />
                    <strong>{name}</strong>
                    <span>{text}</span>
                  </label>
                  {master.presetId === id && (edited || earlier) && (
                    <span className="changed">
                      {edited ? (
                        <small>Changed</small>
                      ) : (
                        <small tabIndex={0} {...tip("earlier-version")}>
                          Earlier version
                        </small>
                      )}
                      <button
                        type="button"
                        aria-label={`Reset ${name}`}
                        {...tip("reset")}
                        onClick={() => {
                          edit((m) => reset(m));
                        }}
                      >
                        Reset
                      </button>
                    </span>
                  )}
                </div>
              ))}
            </div>
          </section>
          <Listen
            projectId={projectId}
            playback={playback}
            waveform={waveform}
          />
          <div className="master-columns">
            <Shape master={master} edit={edit} />
            <Ready
              projectId={projectId}
              target={master.loudnessTarget}
              onTarget={(loudnessTarget) => {
                edit((m) => ({ ...m, loudnessTarget }));
              }}
              check={check}
              changed={changed}
              soloed={tracks.filter((t) => t.settings.solo).map((t) => t.name)}
              onAct={act}
              onOpenMix={onOpenMix}
            />
          </div>
          <footer>
            <span>A note never stops you from exporting</span>
            <button
              type="button"
              className={primary ? "primary" : undefined}
              onClick={onContinue}
            >
              Continue to Export
            </button>
          </footer>
        </>
      )}
    </main>
  );
}
