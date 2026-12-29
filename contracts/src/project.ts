// ProjectDocument v5 (SPEC §4.5): what the mixer plays and the engine renders. This file is the
// source of truth: `just gen-contracts` turns it into project.schema.json, and the engine's
// Pydantic models are generated from that schema.
// Values are musical units (dB, Hz, seconds), never linear gains.

export type StemCount = 4 | 6;
export type Quality = "standard" | "high";

/** What made the project's stems (SPEC §4.8.8). */
export type AppliedPrep = {
  presetId: string;
  presetVersion: string;
  presetHash: string;
  params: Record<string, number | boolean | string>;
  quality: Quality;
};

export type HighPass = {
  enabled: boolean;
  /** @minimum 20 @maximum 2000 */
  freqHz: number;
};

export type LowPass = {
  enabled: boolean;
  /** @minimum 200 @maximum 20000 */
  freqHz: number;
};

/** The drop-in drum loop on its aux track (SPEC §4.8.14). */
export type DrumLoop = {
  /** The drums stem track the loop is aligned against. */
  guideTrackId: string;
  /**
   * `null` until the loop has been aligned or moved by hand; `lagSec`, the base that the nudge
   * starts from, counts as 0 while it is.
   */
  align: {
    lagSec: number;
    /** @minimum 0 @maximum 1 */
    confidence: number;
    method: "auto" | "manual";
    alternatives: number[];
  } | null;
  /** The track's `offsetSec` is `align.lagSec + nudgeMs / 1000`. @minimum -50 @maximum 50 */
  nudgeMs: number;
  /** The loop's own tempo as measured on load (SPEC §4.8.11 step 2); absent when it could not be. @exclusiveMinimum 0 */
  loopBpm?: number;
  seam: { mode: "crossfade"; samples: 662 } | { mode: "fade"; samples: 220 };
};

export type Track = {
  id: string;
  kind: "stem" | "aux";
  name: string;
  /** Project-relative; for a stem track always the unprocessed stem. */
  file: string;
  /** Which file the mixer plays. */
  variant: "raw" | "prepped";
  preppedFile?: string;
  /** A design token name, e.g. `stem.drums`. */
  color: string;
  /** @minimum -60 @maximum 12 */
  trimDb: number;
  /**
   * `null` is −∞.
   * @maximum 6
   */
  faderDb: number | null;
  /** @minimum -1 @maximum 1 */
  pan: number;
  hpf: HighPass;
  lpf: LowPass;
  mute: boolean;
  solo: boolean;
  /**
   * Stems: always 0.
   * @minimum 0
   */
  offsetSec: number;
  loop: { enabled: boolean; startSec?: number; endSec?: number };
  /** Set only on the drum loop's aux track (v4). */
  drumLoop?: DrumLoop;
};

/** What one Hybrid Bus member gets before the bus (SPEC §4.8.13 module table). */
export type BusInsert = {
  bandwidth?: {
    enabled: boolean;
    /** `null` is off. @minimum 8000 @maximum 20000 */
    freqHz: number | null;
    slope: 12 | 24;
  };
  tone?: {
    enabled: boolean;
    /** @minimum -3 @maximum 3 */
    lowGainDb: number;
    /** @minimum -3 @maximum 3 */
    highGainDb: number;
  };
  /** Written by Auto-Match. @minimum -12 @maximum 12 */
  autoGainDb?: number;
  /** @minimum -6 @maximum 6 */
  balanceDb?: number;
  sat?: {
    enabled: boolean;
    /** @minimum 0 @maximum 6 */
    driveDb: number;
    /** @minimum 0 @maximum 60 */
    mixPct: number;
  };
};

/** What Auto-Match last did, so the UI can tell when its inputs have changed (SPEC §4.8.13). */
export type AutoMatchRecord = {
  version: 1;
  /** ISO 8601. */
  ranAt: string;
  inputsHash: string;
  /** Root-relative JSON Pointer to the value it wrote; a flag (`enabled`) is a boolean. */
  values: Record<string, number | string | boolean | null>;
  alignment: { offsetSec: number; alternatives: number[] };
  swing: { grid: "8th" | "16th" | null; guidePct: number | null; loopPct: number | null };
  /** E.g. `swing-mismatch`, `not-enough-onsets`, `tempo-mismatch`. */
  warnings: string[];
};

/**
 * A room send in dB.
 * `null` is −∞.
 * @maximum 0
 */
export type SendDb = number | null;

/** The mixer-stage bus for the drop-in drum workflow (SPEC §4.8.13). */
export type HybridBus = {
  enabled: boolean;
  /** Track ids routed into the bus. */
  members: string[];
  /** The drum loop: sidechain key and Auto-Match subject. */
  keyTrackId: string | null;
  duckTargetIds: string[];
  inserts: Record<string, BusInsert>;
  duck: {
    enabled: boolean;
    /** @minimum 0 @maximum 4 */
    depthDb: number;
    /** @minimum 80 @maximum 250 */
    crossoverHz: number;
    /** @minimum 40 @maximum 400 */
    releaseMs: number;
    /** @minimum 0 @maximum 10 */
    lookaheadMs: number;
    /**
     * Project-relative (not absolute, no `..` segment); the precomputed duck curve. The pattern is
     * a list of non-empty segments, none of them `.` or `..`, written without lookahead because
     * Pydantic's regex engine has none.
     * @pattern ^(?:[^/.][^/]*|\.[^/.][^/]*|\.\.[^/]+)(?:/(?:[^/.][^/]*|\.[^/.][^/]*|\.\.[^/]+))*$
     */
    controlFile?: string;
  };
  room: {
    enabled: boolean;
    irId: "small-room-a" | "small-room-b" | "booth";
    /** Per member. */
    sends: Record<string, SendDb>;
    returnDb: number;
  };
  glue: {
    enabled: boolean;
    /** @minimum -40 @maximum 0 */
    thresholdDb: number;
    /** @minimum 1.5 @maximum 4 */
    ratio: number;
    /** @minimum 0 @maximum 12 */
    kneeDb: number;
    /** @minimum 5 @maximum 50 */
    attackMs: number;
    /** @minimum 50 @maximum 600 */
    releaseMs: number;
    /** @minimum 0 @maximum 6 */
    makeupDb: number;
    /** @minimum 0 @maximum 100 */
    mixPct: number;
  };
  /** Root-relative JSON Pointers the user edited by hand; Auto-Match leaves them alone. */
  touched: string[];
  autoMatch: AutoMatchRecord | null;
};

/** Ends where the next one begins. */
export type Section = {
  id: string;
  name: string;
  /** @minimum 0 */
  startSec: number;
  color: string;
};

/** The three sounds; their values are in `contracts/master-presets.json`. */
export type MasterPresetId = "safe" | "warm" | "vintage";

/** What a Master Preset sets: the modules of the mastering chain (SPEC §4.7.2), in their order. */
export type MasterSettings = {
  /** @minimum -12 @maximum 12 */
  inputTrimDb: number;
  saturation: {
    enabled: boolean;
    type: "tape" | "tube";
    /** @minimum 0 @maximum 9 */
    driveDb: number;
    /** @minimum 0 @maximum 100 */
    mixPct: number;
    /** Tape only: a high shelf at 10 kHz. @minimum -3 @maximum 0 */
    toneDb: number;
    /** Matches the module's output level to its input's, over the whole song. */
    autoGain: boolean;
  };
  /** A low and a high shelf after saturation; absent in settings saved before v6: flat. */
  shelves?: {
    /** @minimum 0 @maximum 3 */
    lowDb: number;
    /** @minimum 100 @maximum 500 */
    lowHz: number;
    /** @minimum -9 @maximum 0 */
    highDb: number;
    /** @minimum 2000 @maximum 10000 */
    highHz: number;
  };
  wowFlutter: {
    enabled: boolean;
    /** Peak pitch deviation. @minimum 0 @maximum 12 */
    wowCents: number;
    /** @minimum 0.3 @maximum 1 */
    wowHz: number;
    /** @minimum 0 @maximum 3 */
    flutterCents: number;
    /** @minimum 4 @maximum 10 */
    flutterHz: number;
    /** How far both rates wander: 1 is up to ±20 %. @minimum 0 @maximum 1 */
    drift: number;
  };
  stereo: {
    enabled: boolean;
    /** Left over right. @minimum 0 @maximum 0.3 */
    asymDb: number;
    /** How much later the right channel is. @asType integer @minimum 0 @maximum 3 */
    asymDelaySamples: number;
    /** @minimum 70 @maximum 130 */
    widthPct: number;
    consoleTolerance: {
      enabled: boolean;
      /** @minimum 0 @maximum 100 */
      amountPct: number;
      /** @asType integer @minimum 0 @maximum 4294967295 */
      seed: number;
    };
  };
  gainDrift: {
    enabled: boolean;
    /** @minimum 0 @maximum 1 */
    depthDb: number;
    /** @minimum 4 @maximum 16 */
    periodSec: number;
  };
  limiter: {
    /** A finished song never goes above -1 dBTP. @minimum -6 @maximum -1 */
    ceilingDbtp: number;
    /** @minimum 50 @maximum 200 */
    releaseMs: number;
  };
};

/** The song's own mastering (v5): full settings, so a retuned sound never changes the song. */
export type MasterChain = MasterSettings & {
  /** The sound the settings started from, and its version, for "Changed" and "Reset". */
  presetId: MasterPresetId;
  presetVersion: string;
  /** Integrated LUFS; `null` is "As it is". */
  loudnessTarget: null | -16 | -14;
};

/**
 * Written into an exported file when filled in (v5, SPEC §4.7.5). All but title and artist are v7,
 * and are not there until the user types in them.
 */
export type ExportSettings = {
  title: string;
  artist: string;
  album?: string;
  genre?: string;
  year?: string;
  track?: string;
};

export type ProjectDocument = {
  schemaVersion: 7;
  id: string;
  name: string;
  sampleRate: 44100;
  bpm: {
    /**
     * `null` until a tempo is estimated or typed.
     * @exclusiveMinimum 0
     */
    value: number | null;
    source: "estimated" | "user";
    /** @minimum 0 */
    firstBeatSec: number;
  };
  source: {
    path: string;
    sha256: string;
    /** @minimum 0 */
    durationSec: number;
    /** `null` for silence. */
    lufsI: number | null;
  };
  separation: {
    stemsKey: string;
    model: "htdemucs" | "htdemucs_6s" | "htdemucs_ft";
    /** 6 if and only if the model is `htdemucs_6s`. */
    stemCount: StemCount;
  } | null;
  prep: AppliedPrep | null;
  /** `null` is a project without a Hybrid Bus: it behaves exactly as in M2. */
  hybridBus: HybridBus | null;
  sections: Section[];
  view: {
    grid: {
      mode: "bars" | "time" | "off";
      bars: 1 | 2 | 4 | 8 | 16;
      seconds: 5 | 10 | 15 | 30;
    };
    showLoudnessLane: boolean;
  };
  /** Stems first, then aux layers. */
  tracks: Track[];
  /** `null`: never mastered, so the newest Warm at -14 LUFS. */
  master: MasterChain | null;
  export: ExportSettings;
  /** ISO 8601; also the revision a save must be based on. */
  updatedAt: string;
};
