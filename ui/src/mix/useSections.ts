/**
 * The sections of the open document (SPEC §4.4.7): adding, moving, naming and removing them, and
 * the one that is selected for loop playback. Edits go through the document, so `⌘Z` covers them.
 */

import { useCallback, useEffect, useMemo, useState } from "react";

import type { ProjectDocument } from "../../../contracts/src/project";
import type { LoopRange } from "../stemPlayer";
import { BEATS_PER_BAR, snapToGrid } from "./rules";
import {
  addSection,
  moveSection,
  removeSection,
  renameSection,
  sectionRanges,
  type SectionRange,
} from "./sections";
import { useAddSectionKey } from "./useAddSectionKey";

export interface Sections {
  ranges: SectionRange[];
  /** The id of the section that loops, or `null`. */
  selected: string | null;
  /** Ends loop playback, without moving the playhead. */
  clearLoop: () => void;
  /** Ends loop playback when `seconds` is outside the looped range. */
  seeked: (seconds: number) => void;
  /** At the playhead. */
  add: () => void;
  /** A drag: snapped to bars when Snap is on. */
  drag: (id: string, sec: number, gesture?: string) => void;
  /** An arrow key: always where it says, Snap or not. */
  nudge: (id: string, sec: number, gesture?: string) => void;
  remove: (id: string) => void;
  rename: (id: string, name: string) => void;
  /** Loops the section from its start; again, and it plays on. */
  select: (id: string) => void;
}

export function useSections({
  doc,
  edit,
  duration,
  snap,
  playhead,
  setLoop,
  seekTo,
}: {
  doc: ProjectDocument | null;
  edit: (
    change: (d: ProjectDocument) => ProjectDocument,
    gesture?: string,
  ) => void;
  duration: number;
  /** Whether Snap is on. */
  snap: boolean;
  /** Where the playhead is right now. */
  playhead: () => number;
  setLoop: (range: LoopRange | null) => void;
  seekTo: (sec: number) => void;
}): Sections {
  const [selected, setSelected] = useState<string | null>(null);
  const sections = doc?.sections;
  const ranges = useMemo(
    () => sectionRanges(sections ?? [], duration),
    [sections, duration],
  );
  const range = ranges.find((r) => r.section.id === selected);
  const startSec = range?.startSec;
  const endSec = range?.endSec;
  useEffect(() => {
    setLoop(
      startSec === undefined || endSec === undefined
        ? null
        : { startSec, endSec },
    );
  }, [startSec, endSec, setLoop]);

  const clearLoop = useCallback((): void => {
    setSelected(null);
    setLoop(null);
  }, [setLoop]);
  const seeked = useCallback(
    (seconds: number): void => {
      if (startSec === undefined || endSec === undefined) return;
      if (seconds < startSec || seconds >= endSec) clearLoop();
    },
    [startSec, endSec, clearLoop],
  );

  const move = (id: string, to: number, gesture?: string): void => {
    edit(
      (d) => ({ ...d, sections: moveSection(d.sections, id, to, duration) }),
      gesture,
    );
  };
  const add = (): void => {
    const at = playhead();
    edit((d) => ({
      ...d,
      sections: addSection(d.sections, at, crypto.randomUUID()),
    }));
  };
  useAddSectionKey(add);

  return {
    ranges,
    selected,
    clearLoop,
    seeked,
    add,
    drag: (id, sec, gesture) => {
      move(
        id,
        snap
          ? snapToGrid(
              sec,
              doc?.bpm ?? { value: null, firstBeatSec: 0 },
              BEATS_PER_BAR,
            )
          : sec,
        gesture,
      );
    },
    nudge: move,
    remove: (id) => {
      edit((d) => ({ ...d, sections: removeSection(d.sections, id) }));
      if (selected === id) setSelected(null);
    },
    rename: (id, name) => {
      edit((d) => ({ ...d, sections: renameSection(d.sections, id, name) }));
    },
    select: (id) => {
      if (selected === id) {
        clearLoop();
        return;
      }
      const target = ranges.find((r) => r.section.id === id);
      if (!target) return;
      setSelected(id);
      setLoop({ startSec: target.startSec, endSec: target.endSec });
      seekTo(target.startSec);
    },
  };
}
