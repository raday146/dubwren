import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";

import BpmEditor from "./BpmEditor";
import ErrorNotice from "./ErrorNotice";
import Export from "./export/Export";
import { useSongExport } from "./export/useSongExport";
import {
  formatChannels,
  formatDate,
  formatDuration,
  formatLufs,
  formatRate,
} from "./format";
import type { ImportedSource } from "./Library";
import Master from "./master/Master";
import { useMixCheck } from "./master/useMixCheck";
import { BufferCache } from "./mix/bufferCache";
import Mix from "./mix/Mix";
import { MonitorBadge } from "./mix/MonitorPanel";
import { lastScreen, setLastScreen } from "./preferences";
import { PrimaryScope } from "./primary";
import Split, { projectIdOf } from "./Split";
import { Steps, type Step } from "./Steps";
import { useDocumentStore } from "./useProjectDocument";
import { Waveform } from "./Waveform";
import type { PrepTrack, TrackFile } from "./prep/types";

/**
 * A song's screens (SPEC §5.3): Split, Mix, Master and Export, under a header with its length and
 * tempo. It stays mounted while another screen shows, so a running job is still followed. All but
 * Split are only mounted while they show, so their players hold no audio longer (§4.4.1); the
 * document, its undo history, the last check and an export stay with the project.
 */
export default function Project({
  source,
  active,
  onBack,
  onBusy,
  onSaved,
}: {
  source: ImportedSource;
  active: boolean;
  onBack: () => void;
  onBusy: (busy: boolean) => void;
  /** The document on disk is a newer one. */
  onSaved?: () => void;
}): React.JSX.Element {
  const projectId = projectIdOf(source.projectDir);
  const [waveform, setWaveform] = useState<TrackFile | null>(null);
  const [waveformError, setWaveformError] = useState<string | null>(null);

  const [attempt, setAttempt] = useState(0);

  // Kept while Mix is not shown, so its undo history survives a visit to Split.
  const documents = useDocumentStore(projectId);
  // A check goes on, and its result stays, while the user is away to act on it.
  const check = useMixCheck(projectId, documents);
  // An export goes on, and waits to be seen, while another screen or another song shows.
  const exporting = useSongExport(projectId, documents);
  const [splitBusy, setSplitBusy] = useState(false);
  const busy =
    splitBusy || exporting.state.kind !== "idle" || exporting.outcome !== null;
  useEffect(() => {
    onBusy(busy);
  }, [busy, onBusy]);
  const savedAt = useSyncExternalStore(
    documents.subscribe,
    () => documents.snapshot().doc?.updatedAt,
  );
  const tempoSource = useSyncExternalStore(documents.subscribe, () => {
    const bpm = documents.snapshot().doc?.bpm;
    return bpm?.value == null ? undefined : bpm.source;
  });
  useEffect(() => {
    if (savedAt !== undefined) onSaved?.();
  }, [savedAt, onSaved]);
  // One for all screens: what Split has read, Mix does not read again (§4.4.1).
  const [audio] = useState(() => new BufferCache());
  useEffect(() => {
    // Another project may need the memory.
    if (!active) audio.clear();
  }, [active, audio]);
  // Mix puts its transport in the header.
  const [transport, setTransport] = useState<HTMLElement | null>(null);
  const [view, setView] = useState<Step>(() => lastScreen(projectId));
  const showStep = (step: Step): void => {
    setView(step);
    setLastScreen(projectId, step);
    // A button at the foot of a long screen opens the next one at its top.
    document.documentElement.scrollTop = 0;
  };
  const splitShows = active && view === "split";
  // Tempo saves: the core writes them into the document, so an open Mix reads it again.
  const [tempoWrites, setTempoWrites] = useState(0);
  const onTempoSaved = useCallback(() => {
    setTempoWrites((n) => n + 1);
    // Split's Drum Loop slot reads the tempo from the document too.
    void documents.load();
  }, [documents]);
  const [variants, setVariants] =
    useState<Record<string, PrepTrack["variant"]>>();

  useEffect(() => {
    let alive = true;
    invoke<TrackFile | null>("source_waveform", { projectId })
      .then((track) => {
        if (alive) setWaveform(track);
      })
      .catch((err: unknown) => {
        if (alive) setWaveformError(String(err));
      });
    return () => {
      alive = false;
    };
  }, [projectId, attempt]);

  return (
    <PrimaryScope>
      <div className="project" data-view={view} hidden={!active}>
        <header className="screen-header">
          <button type="button" onClick={onBack}>
            ← Library
          </button>
          <h1>{source.name}</h1>
          {view === "mix" && <div ref={setTransport} />}
          {view === "master" && <MonitorBadge />}
          <div className="song-tempo">
            {view !== "mix" && (
              <span className="num">{formatDuration(source.durationSec)}</span>
            )}
            <span aria-hidden="true">·</span>
            <BpmEditor projectDir={source.projectDir} onSaved={onTempoSaved} />
          </div>
          <Steps current={view} onChange={showStep} />
        </header>
        {active && view === "mix" && (
          // A screen of its own: Split stays mounted behind it, with its own primary button.
          <PrimaryScope>
            <Mix
              projectId={projectId}
              coreWrites={tempoWrites}
              store={documents}
              audio={audio}
              onVariants={setVariants}
              header={transport}
            />
          </PrimaryScope>
        )}
        {active && view === "master" && (
          <PrimaryScope>
            <Master
              projectId={projectId}
              coreWrites={tempoWrites}
              store={documents}
              audio={audio}
              waveform={waveform}
              check={check}
              onOpenMix={() => {
                showStep("mix");
              }}
              onContinue={() => {
                showStep("export");
              }}
            />
          </PrimaryScope>
        )}
        {active && view === "export" && (
          <PrimaryScope>
            <Export
              projectId={projectId}
              projectDir={source.projectDir}
              store={documents}
              exporting={exporting}
              onOpenMix={() => {
                showStep("mix");
              }}
            />
          </PrimaryScope>
        )}
        <main className="split" hidden={view !== "split"}>
          <div role="group" aria-label="Song info" className="facts">
            <span className="num">{formatRate(source.sr)}</span>
            <span>{formatChannels(source.channels)}</span>
            <span className="num">{formatLufs(source.lufsI)}</span>
            {source.importedAt ? (
              <span>Imported {formatDate(source.importedAt)}</span>
            ) : null}
            {tempoSource && (
              <span>
                Tempo {tempoSource === "user" ? "set by you" : "estimated"}
              </span>
            )}
            {source.warnings.map((warning) => (
              <span key={warning}>{warning}</span>
            ))}
          </div>
          <Split
            projectDir={source.projectDir}
            active={splitShows}
            variants={variants}
            onBusy={setSplitBusy}
            onContinue={() => {
              showStep("mix");
            }}
            store={documents}
            audio={audio}
          >
            <div className="source-wave">
              {waveform && <Waveform track={waveform} />}
            </div>
            {waveformError && (
              <ErrorNotice
                message={waveformError}
                action={{
                  label: "Try again",
                  run: () => {
                    setWaveformError(null);
                    setAttempt((n) => n + 1);
                  },
                }}
                report={{ projectId, error: waveformError }}
              />
            )}
          </Split>
        </main>
      </div>
    </PrimaryScope>
  );
}
