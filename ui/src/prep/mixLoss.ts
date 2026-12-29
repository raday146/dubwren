/**
 * What a prep run takes out of the mix (SPEC §5.3 Split). The core's rule is
 * `apply` in src-tauri/src/prep/state.rs: a stem track the new choice also makes keeps its
 * settings but plays its prepped file again; any other goes, from the Hybrid Bus too.
 */
import type {
  HybridBus,
  ProjectDocument,
  Track,
} from "../../../contracts/src/project";
import { trackName } from "../words";
import type { PrepPreset } from "./types";

export interface MixLoss {
  /** The rows that go, with what the user set on each. */
  rows: { name: string; settings: string[] }[];
  /** The rows that stay but go back from Raw to Prep. */
  toPrep: string[];
}

/** What differs from the track the core would make anew (`new_track`). */
function settingsOf(track: Track, doc: ProjectDocument): string[] {
  const { hpf, lpf } = track;
  const bus = doc.hybridBus;
  const guide = track.id.endsWith(".guide");
  const set: [string, boolean][] = [
    ["level", track.trimDb !== 0 || track.faderDb !== 0],
    ["pan", track.pan !== 0],
    [
      "filters",
      hpf.enabled || lpf.enabled || hpf.freqHz !== 20 || lpf.freqHz !== 20_000,
    ],
    ["Mute and Solo", track.mute !== guide || track.solo],
    ["Raw or Prep", isRaw(track)],
    ["Hybrid Bus settings", !!bus && setInBus(track.id, bus)],
  ];
  return set.filter(([, changed]) => changed).map(([name]) => name);
}

/**
 * Whether the user set this track's part in the Hybrid Bus (`touched`, §4.8.13). The core puts
 * `no_drums` in it by itself (`create_bus` in hybrid_bus.rs), which is nothing of the user's.
 */
function setInBus(id: string, bus: HybridBus): boolean {
  const { touched } = bus;
  const chosen = (["members", "duckTargetIds"] as const).some(
    (list) =>
      touched.includes(`/hybridBus/${list}`) &&
      bus[list].includes(id) !== (id === "no_drums"),
  );
  return (
    chosen ||
    touched.includes(`/hybridBus/room/sends/${id}`) ||
    touched.some((path) => path.startsWith(`/hybridBus/inserts/${id}/`))
  );
}

const isRaw = (track: Track): boolean =>
  track.variant === "raw" && track.preppedFile !== undefined;

export function mixLoss(doc: ProjectDocument, next: PrepPreset): MixLoss {
  const made = new Set(
    next.outputs.map((o) => (o.role === "guide" ? `${o.stem}.guide` : o.stem)),
  );
  const stems = doc.tracks.filter((t) => t.kind === "stem");
  return {
    rows: stems
      .filter((t) => !made.has(t.id))
      .map((t) => ({ name: trackName(t.id), settings: settingsOf(t, doc) }))
      .filter((row) => row.settings.length > 0),
    toPrep: stems
      .filter((t) => made.has(t.id) && isRaw(t))
      .map((t) => trackName(t.id)),
  };
}
