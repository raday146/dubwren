import { useCallback, useRef, useState } from "react";

import Library, { type ImportedSource } from "./Library";
import Project from "./Project";
import { Settings } from "./Settings";

type View = "library" | "settings" | "project";

/**
 * The app's screens: Library, a song's screens and Settings (SPEC §5.2).
 */
export function Studio(): React.JSX.Element {
  const [view, setView] = useState<View>("library");
  // The last opened project, plus any with a job still running, so it is still followed.
  const [opened, setOpened] = useState<ImportedSource[]>([]);
  const [current, setCurrent] = useState<string | null>(null);
  const busy = useRef(new Set<string>());
  // Counts what a song wrote, so an open Library shows it: a finished job, a late save.
  const [changes, setChanges] = useState(0);
  const changed = useCallback(() => {
    setChanges((n) => n + 1);
  }, []);
  const open = useCallback((next: ImportedSource): void => {
    const dir = next.projectDir;
    setOpened((all) => [
      ...all.filter(
        (p) => p.projectDir !== dir && busy.current.has(p.projectDir),
      ),
      all.find((p) => p.projectDir === dir) ?? next,
    ]);
    setCurrent(dir);
    setView("project");
  }, []);
  const isBusy = useCallback((dir: string) => busy.current.has(dir), []);
  // Unmounts the song's screens, so nothing of it is saved again, and reads the list anew.
  const trashed = useCallback(
    (dir: string): void => {
      setOpened((all) => all.filter((p) => p.projectDir !== dir));
      changed();
    },
    [changed],
  );
  const toLibrary = (): void => {
    setView("library");
  };
  return (
    <section>
      <div data-testid="studio" className="studio">
        {/* Always mounted: an import's outcome must not be lost by looking elsewhere. */}
        <div className="lobby lobby-screen bleed" hidden={view !== "library"}>
          <Library
            active={view === "library"}
            changes={changes}
            onOpen={open}
            onSettings={() => setView("settings")}
            isBusy={isBusy}
            onTrashed={trashed}
          />
        </div>
        {view === "settings" && <Settings onClose={toLibrary} />}
        {opened.map((source) => (
          <Project
            key={source.projectDir}
            source={source}
            active={view === "project" && current === source.projectDir}
            onBack={toLibrary}
            onBusy={(on) => {
              if (on) busy.current.add(source.projectDir);
              else if (busy.current.delete(source.projectDir)) changed();
            }}
            onSaved={changed}
          />
        ))}
      </div>
    </section>
  );
}
