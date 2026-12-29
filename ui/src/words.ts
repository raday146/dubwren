/**
 * What a person reads for the terms of the code and of SPEC.md (§5.1). Ids, stored names and file
 * names keep the terms. The studio screens take their words from here as they are redesigned.
 */
import { stemLabel } from "./format";

export const WORDS = {
  no_drums: "Music",
  "drums.guide": "Old drums",
  drumLoop: "New drums",
  // Built-in Prep Presets, by id.
  raw: "Just split it",
  "drum-replace-prep": "Replace the drums",
  "lofi-tape-prep": "Lo-fi tape stems",
  // No longer offered: it names what made the stems of an older song.
  "raw-6": "Split into six",
  autoMatch: "Match to song",
  duckDepth: "Make room",
  highPass: "Low cut",
  lowPass: "High cut",
  aux: "Added sound",
  masterPreset: "Sound",
  exactPreview: "Make exact preview",
  mixCheck: "Is it ready?",
  mixOnly: "Mix without mastering",
} as const;

/** The built-in Prep Presets' texts on their cards (§5.3 Split), by id. */
const CARD_TEXTS: Record<string, string> = {
  raw: "Four clean stems, no processing.",
  "drum-replace-prep":
    "Removes the drums and keeps them as a silent guide for your loop.",
  "lofi-tape-prep":
    "Gentle tape warmth. Drums and vocals stay clean unless you turn them on.",
};

const word = (id: string): string | undefined =>
  (WORDS as Record<string, string>)[id];

/** What a preset id reads as; a custom one that is gone keeps its id. */
export function presetIdName(id: string): string {
  return word(id) ?? id;
}

/** A stem track by its id: `no_drums` is "Music", `drums.guide` "Old drums", `bass` "Bass". */
export function trackName(id: string): string {
  return word(id) ?? stemLabel(id);
}

/** A built-in by the word for its id; a custom one by the name the user gave it. */
export function presetName(preset: {
  id: string;
  name: string;
  builtIn: boolean;
}): string {
  return (preset.builtIn ? word(preset.id) : undefined) ?? preset.name;
}

/** A custom preset's own description is a copy of its built-in's, so it shows the same text. */
export function presetText(preset: {
  id: string;
  description: string;
  basedOn?: { id: string };
}): string {
  return CARD_TEXTS[preset.basedOn?.id ?? preset.id] ?? preset.description;
}
