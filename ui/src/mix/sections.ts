/** Sections (SPEC §4.4.7): the rules for adding, moving and naming them. */

import type { Section } from "../../../contracts/src/project";
import { clamp } from "./rules";

/** What a new section is called, in turn: the usual parts of a song. */
const NAMES = ["Intro", "Verse", "Chorus", "Bridge", "Breakdown", "Outro"];
/** Section colour tokens; `theme.css` maps them to colours. */
export const SECTION_COLORS = NAMES.map((_, i) => `section.${String(i + 1)}`);

/** Two sections closer than this are the same spot. */
const SAME_SPOT_SEC = 0.001;

/** Positions are kept to the millisecond, as the first-beat marker's are. */
const ms = (sec: number): number => Math.round(sec * 1000) / 1000;

function byStart(a: Section, b: Section): number {
  return a.startSec - b.startSec;
}

/** A section at `startSec`; `sections` itself when one already starts there. */
export function addSection(
  sections: Section[],
  startSec: number,
  id: string,
): Section[] {
  if (sections.some((s) => Math.abs(s.startSec - startSec) < SAME_SPOT_SEC)) {
    return sections;
  }
  const n = sections.length % NAMES.length;
  const added = {
    id,
    name: NAMES[n] as string,
    startSec,
    color: SECTION_COLORS[n] as string,
  };
  return [...sections, { ...added, startSec: ms(startSec) }].sort(byStart);
}

/** Moves a section's start, inside the song; the list stays in time order. */
export function moveSection(
  sections: Section[],
  id: string,
  startSec: number,
  durationSec: number,
): Section[] {
  const at = ms(clamp(startSec, { min: 0, max: durationSec }));
  return sections
    .map((s) => (s.id === id ? { ...s, startSec: at } : s))
    .sort(byStart);
}

export function removeSection(sections: Section[], id: string): Section[] {
  return sections.filter((s) => s.id !== id);
}

export function renameSection(
  sections: Section[],
  id: string,
  name: string,
): Section[] {
  const trimmed = name.trim();
  if (!trimmed) return sections;
  return sections.map((s) => (s.id === id ? { ...s, name: trimmed } : s));
}

export interface SectionRange {
  section: Section;
  startSec: number;
  endSec: number;
}

/** A section ends where the next one begins; the last one at the end of the song. */
export function sectionRanges(
  sections: Section[],
  durationSec: number,
): SectionRange[] {
  const sorted = [...sections].sort(byStart);
  return sorted.map((section, i) => ({
    section,
    startSec: section.startSec,
    endSec: sorted[i + 1]?.startSec ?? Math.max(durationSec, section.startSec),
  }));
}
