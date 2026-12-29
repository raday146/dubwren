/** The slice of a Prep Preset (SPEC §4.8.4) the Split screen needs. */
export type ParamValue = number | boolean | string;

export interface ExposedParam {
  label: string;
  /** RFC 6901 pointers into the preset; a boolean knob sets `.../enabled` fields. */
  targets: { pointer: string; map?: { mul?: number; add?: number } }[];
  kind: "number" | "boolean" | "enum";
  min?: number;
  max?: number;
  step?: number;
  unit?: "dB" | "Hz" | "%" | "¢";
  options?: string[];
  default: ParamValue;
}

/** One configured op: its settings by field name (SPEC §4.8.4). */
export interface PrepStep {
  op: string;
  enabled?: boolean;
  [field: string]: ParamValue | undefined;
}

export interface PrepPreset {
  id: string;
  version: string;
  name: string;
  description: string;
  builtIn: boolean;
  /** Set on a Custom Prep Preset: the built-in it was saved from (SPEC §4.8.12). */
  basedOn?: { id: string; version: string };
  separation: { model: string; needs: string[] };
  derive?: { name: string; method: string }[];
  outputs: {
    stem: string;
    role: "main" | "guide";
    chain: PrepStep[];
  }[];
  params?: Record<string, ExposedParam>;
}

export type Quality = "standard" | "high";

/** `prep_plan`'s result (SPEC §4.8.5). */
export interface PrepPlan {
  separation: {
    action: "reuse" | "run";
    model: string;
    stemCount?: number;
    stemsKey: string | null;
    /** What made the stems the project has; absent while it has none. */
    current?: { overlap: number; shifts: number };
  };
  derive: { name: string; method: string; cached: boolean }[];
  outputs: { stem: string; role: "main" | "guide"; cached: boolean }[];
  presetHash: string;
  estimatedSec: number;
}

/** A WAV and its peak files: `TrackFile` in src-tauri/src/peaks.rs. */
export interface TrackFile {
  name: string;
  wav: string;
  channels: number;
  frames: number;
  sampleRate: number;
  peaks: { spp: number; path: string }[];
}

/** A stem track of the last prep run (src-tauri/src/prep/tracks.rs). */
export interface PrepTrack {
  id: string;
  name: string;
  role: "main" | "guide";
  label: "guide" | null;
  muted: boolean;
  variant: "raw" | "prepped";
  raw: TrackFile;
  prepped: TrackFile | null;
  /** Integrated loudness of each file, from `prep.json`; `null` when not known. */
  lufsI: { raw: number | null; prepped: number | null };
}

/** A custom preset file that failed its load-time check (`prep_custom_failures`). */
export interface CustomFailure {
  file: string;
  path: string;
  reason: string;
}

/** `PresetValues` (SPEC §4.8.12): knob values plus changed step values by JSON Pointer. */
export interface PresetValues {
  params: Record<string, ParamValue>;
  steps: Record<string, ParamValue>;
}

/** What made a project's stems (`AppliedPrep`, SPEC §4.8.8). */
export interface AppliedPrep {
  presetId: string;
  presetVersion: string;
  quality: Quality;
  params: Record<string, ParamValue>;
}

/** The low-level `separate` speed controls (SPEC §4.3), as the core accepts them. */
export interface Advanced {
  overlap?: number;
  shifts?: number;
  segment?: number;
  device?: "cpu";
}
