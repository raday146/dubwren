/**
 * The Master Presets (SPEC §4.7.2): the same file the engine reads. A song keeps its full settings
 * and the version of the sound they started from, so retuning a sound never changes the song.
 */
import data from "../../../contracts/master-presets.json";
import type {
  MasterChain,
  MasterPresetId,
  MasterSettings,
} from "../../../contracts/src/project";
import { FLAT } from "./settings";

interface Release {
  version: string;
  settings: MasterSettings;
}

/** Every released version of each sound, newest last. */
export type MasterPresets = Record<MasterPresetId, Release[]>;

export const MASTER_PRESETS = data.presets as MasterPresets;

function chain(
  presetId: MasterPresetId,
  release: Release,
  loudnessTarget: MasterChain["loudnessTarget"],
): MasterChain {
  return {
    ...release.settings,
    presetId,
    presetVersion: release.version,
    loudnessTarget,
  };
}

function newest(presets: MasterPresets, id: MasterPresetId): Release {
  const release = presets[id].at(-1);
  if (!release) throw new Error(`The sound ${id} has no version.`);
  return release;
}

/** The newest version of a sound. The loudness is the song's, not the sound's. */
export function pick(
  id: MasterPresetId,
  loudnessTarget: MasterChain["loudnessTarget"],
  presets: MasterPresets = MASTER_PRESETS,
): MasterChain {
  return chain(id, newest(presets, id), loudnessTarget);
}

/** What `master: null` means. */
export const NEVER_MASTERED: MasterChain = pick(
  data.default.presetId as MasterPresetId,
  data.default.loudnessTarget as MasterChain["loudnessTarget"],
);

/** The sound as it was in the version the song started from. */
export function stored(
  master: MasterChain,
  presets: MasterPresets = MASTER_PRESETS,
): MasterChain {
  const { presetId, presetVersion, loudnessTarget } = master;
  const release =
    presets[presetId].find((r) => r.version === presetVersion) ??
    newest(presets, presetId);
  return chain(presetId, release, loudnessTarget);
}

function same(a: unknown, b: unknown): boolean {
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) {
    return a === b;
  }
  const [left, right] = [a, b] as Record<string, unknown>[];
  const keys = Object.keys({ ...left, ...right });
  return keys.every((key) => same(left?.[key], right?.[key]));
}

/** To the newest version of the song's sound; its loudness stays. */
export function reset(
  master: MasterChain,
  presets: MasterPresets = MASTER_PRESETS,
): MasterChain {
  return pick(master.presetId, master.loudnessTarget, presets);
}

/** Whether the sound has been retuned since the song took it. */
export function isEarlier(
  master: MasterChain,
  presets: MasterPresets = MASTER_PRESETS,
): boolean {
  return master.presetVersion !== newest(presets, master.presetId).version;
}

/** Whether the user changed the sound since picking it. */
export function isChanged(
  master: MasterChain,
  presets: MasterPresets = MASTER_PRESETS,
): boolean {
  const flat = (m: MasterChain): MasterChain => ({ shelves: FLAT, ...m });
  return !same(flat(master), flat(stored(master, presets)));
}
