import { invoke } from "@tauri-apps/api/core";
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useState,
} from "react";

import ErrorNotice from "../ErrorNotice";
import { RANK, usePrimary } from "../primary";
import { presetIdName, presetName, presetText } from "../words";
import AdvancedSettings from "./AdvancedSettings";
import {
  basedOnLine,
  CardActions,
  LoadFailures,
  SaveCustom,
} from "./CustomPresets";
import { planLine } from "./planLine";
import StepSettings from "./StepSettings";
import { withoutPointers } from "./stepFields";
import type {
  Advanced,
  AppliedPrep,
  CustomFailure,
  ExposedParam,
  ParamValue,
  PrepPlan,
  PrepPreset,
  Quality,
} from "./types";

/** What `Split` hands to `prep_run`. */
export interface PrepRunRequest {
  presetId: string;
  params: Record<string, ParamValue>;
  quality: Quality;
  /** Separation speed controls; absent while none was set. */
  advanced?: Advanced;
}

/** The plan is refreshed this long after the last change, so dragging a slider is one request. */
const PLAN_DELAY_MS = 120;

/** Display text for enum options; an option not listed here shows as it is. */
const OPTION_LABELS: Record<string, string> = {
  minus: "Original − drums",
  add: "Sum of stems",
};

/** Helper copy under a knob, by knob name (SPEC §4.8.10 decision). */
const KNOB_HELP: Record<string, string> = {
  method:
    "Original − drums keeps the music exactly as it was. Try Sum of stems if you still hear cymbals.",
};

/** Knob names that a word on screen (SPEC §5.1) replaces. */
const KNOB_LABELS: Record<string, string> = { method: "Music made from" };

const QUESTION = "What do you want to do with this track?";

function defaultsOf(preset: PrepPreset): Record<string, ParamValue> {
  return Object.fromEntries(
    Object.entries(preset.params ?? {}).map(([name, knob]) => [
      name,
      knob.default,
    ]),
  );
}

function formatNumber(value: number, knob: ExposedParam): string {
  const decimals = (knob.step ?? 1) % 1 === 0 ? 0 : 1;
  return `${value.toFixed(decimals)}${knob.unit ? ` ${knob.unit}` : ""}`;
}

function Knob({
  id,
  knob,
  value,
  onChange,
}: {
  id: string;
  knob: ExposedParam;
  value: ParamValue;
  onChange: (value: ParamValue) => void;
}): React.JSX.Element {
  const help = KNOB_HELP[id];
  const name = KNOB_LABELS[id] ?? knob.label;
  const helpId = `knob-help-${id}`;
  return (
    <div>
      {knob.kind === "enum" && (
        <div
          role="radiogroup"
          className="choices"
          aria-label={name}
          aria-describedby={help ? helpId : undefined}
        >
          <span>{name}</span>{" "}
          {(knob.options ?? []).map((option) => (
            <label key={option}>
              <input
                type="radio"
                name={`knob-${id}`}
                aria-label={OPTION_LABELS[option] ?? option}
                checked={value === option}
                onChange={() => {
                  onChange(option);
                }}
              />
              {OPTION_LABELS[option] ?? option}{" "}
            </label>
          ))}
        </div>
      )}
      {knob.kind === "number" && typeof value === "number" && (
        <label>
          {name}{" "}
          <input
            type="range"
            aria-label={name}
            min={knob.min}
            max={knob.max}
            step={knob.step}
            value={value}
            onChange={(e) => {
              onChange(Number(e.target.value));
            }}
          />{" "}
          <output>{formatNumber(value, knob)}</output>
        </label>
      )}
      {knob.kind === "boolean" && (
        <label>
          <input
            type="checkbox"
            aria-label={name}
            checked={value === true}
            onChange={(e) => {
              onChange(e.target.checked);
            }}
          />{" "}
          {name}
        </label>
      )}
      {help && <small id={helpId}>{help}</small>}
    </div>
  );
}

function PresetCard({
  preset,
  all,
  selected,
  inUse,
  separates,
  onSelect,
  onChanged,
}: {
  preset: PrepPreset;
  all: PrepPreset[];
  selected: boolean;
  /** It made the stems, and another card is the chosen one. */
  inUse: boolean;
  /** The stems there are will not do for it. */
  separates: boolean;
  onSelect: () => void;
  onChanged: () => void;
}): React.JSX.Element {
  const about = useId();
  const basedOn = basedOnLine(preset, all);
  return (
    <div className="card">
      <label data-tip="preset">
        <input
          type="radio"
          name="prep-preset"
          aria-label={presetName(preset)}
          aria-describedby={`${about} tip-preset`}
          checked={selected}
          onChange={onSelect}
        />
        <strong>{presetName(preset)}</strong>
        <span id={about}>
          {!preset.builtIn && <span className="badge">Custom</span>}{" "}
          <span>{presetText(preset)}</span>{" "}
          {basedOn && <small>{basedOn}</small>}{" "}
          {inUse && <small>In use now.</small>}{" "}
          {separates && (
            <span className="separates">Needs a new separation.</span>
          )}
        </span>
      </label>
      {!preset.builtIn && <CardActions preset={preset} onChanged={onChanged} />}
    </div>
  );
}

const QUALITY_LABELS: Record<Quality, string> = {
  standard: "Standard",
  high: "High quality",
};

/** The cards' order: the built-ins as the core lists them, then the custom ones. */
function inOrder(presets: PrepPreset[]): PrepPreset[] {
  return [
    ...presets.filter((p) => p.builtIn),
    ...presets.filter((p) => !p.builtIn),
  ];
}

/**
 * The choices (Prep Presets) as cards, "More options" under them, and the screen's last line:
 * the plan, `actions` and the main button (SPEC §5.3 Split). `children` stand between the two.
 */
export default function PrepPanel({
  projectId,
  onRun,
  busy = false,
  made = null,
  onPresets,
  mainButton,
  onContinue,
  actions,
  children,
}: {
  projectId: string;
  onRun: (request: PrepRunRequest) => void;
  busy?: boolean;
  /** What made the stems on screen, once there are some. */
  made?: AppliedPrep | null;
  /** Told the preset list, for screens that name a preset. */
  onPresets?: (presets: PrepPreset[]) => void;
  /** Goes on to Mix: the main button once the stems are what the settings ask for. */
  onContinue?: () => void;
  mainButton?: React.Ref<HTMLButtonElement>;
  /** Buttons beside the main one. */
  actions?: React.ReactNode;
  children?: React.ReactNode;
}): React.JSX.Element {
  // The last in line: an error's fix comes first (§5.1).
  const primary = usePrimary(RANK.run);
  const title = useId();
  const [presets, setPresets] = useState<PrepPreset[] | null>(null);
  const [presetId, setPresetId] = useState<string | null>(null);
  const [changes, setChanges] = useState<Record<string, ParamValue>>({});
  const [wantHigh, setWantHigh] = useState(false);
  const [advanced, setAdvanced] = useState<Advanced>({});
  const [planned, setPlanned] = useState<{
    key: string;
    plan: PrepPlan;
  } | null>(null);
  /** What went wrong; without a `retry` of its own, loading and planning are done again. */
  const [error, setError] = useState<{
    message: string;
    retry?: () => void;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [failures, setFailures] = useState<CustomFailure[]>([]);
  /** Step edits not saved yet, by JSON Pointer (SPEC §4.8.12 `PresetValues.steps`). */
  const [stepEdits, setStepEdits] = useState<Record<string, ParamValue>>({});

  /** Cards (built-ins and custom presets alike) and the files that failed to load. */
  const refresh = useCallback(
    (selectId?: string, alive: () => boolean = () => true): Promise<void> => {
      invoke<CustomFailure[]>("prep_custom_failures")
        .then((list) => {
          if (alive()) setFailures(Array.isArray(list) ? list : []);
        })
        .catch(() => undefined);
      return invoke<PrepPreset[]>("prep_list_presets")
        .then((list) => {
          if (!alive()) return;
          setPresets(list);
          setPresetId((current) => {
            const want = selectId ?? current;
            return want && list.some((p) => p.id === want)
              ? want
              : (list[0]?.id ?? null);
          });
        })
        .catch((err: unknown) => {
          if (alive()) setError({ message: String(err) });
        });
    },
    [],
  );
  /** A preset of an older version that made the stems (six stems) stays until another is picked. */
  const [picked, setPicked] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void refresh(undefined, () => !cancelled);
    return () => {
      cancelled = true;
    };
  }, [refresh, attempt]);

  useEffect(() => {
    if (presets) onPresets?.(presets);
  }, [presets, onPresets]);

  // The selection follows what made the stems, so a reopened project shows its own settings.
  const [restored, setRestored] = useState<string | null>(null);
  const madeKey = made && JSON.stringify(made);
  if (made && presets && madeKey !== restored) {
    setRestored(madeKey);
    const used = presets.find((p) => p.id === made.presetId);
    if (used) {
      setPresetId(used.id);
      setWantHigh(made.quality === "high");
      // A knob a newer version of the preset dropped is left out.
      setChanges(
        Object.fromEntries(
          Object.entries(made.params).filter(
            ([name]) => used.params?.[name] !== undefined,
          ),
        ),
      );
      setStepEdits({});
    }
  }

  const preset = presets?.find((p) => p.id === presetId) ?? null;
  const values = useMemo(
    () => (preset ? { ...defaultsOf(preset), ...changes } : {}),
    [preset, changes],
  );
  const quality: Quality = wantHigh ? "high" : "standard";

  // A plan is only shown (and Run only enabled) for the settings it was made for.
  const asked = Object.values(advanced).some((v) => v !== undefined)
    ? advanced
    : undefined;
  const planKey = JSON.stringify([
    projectId,
    preset?.id,
    values,
    quality,
    asked,
  ]);
  const plan = planned?.key === planKey ? planned.plan : null;

  useEffect(() => {
    // The engine is working on a job: a plan would only wait behind it (and the job's outcome
    // changes the plan), so ask again when it is done.
    if (!preset || busy) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      invoke<PrepPlan>("prep_plan", {
        projectId,
        presetId: preset.id,
        params: values,
        quality,
        advanced: asked,
      })
        .then((next) => {
          if (cancelled) return;
          setPlanned({ key: planKey, plan: next });
          setError(null);
        })
        .catch((err: unknown) => {
          if (!cancelled) setError({ message: String(err) });
        });
    }, PLAN_DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [projectId, preset, values, quality, asked, busy, planKey, attempt]);

  // Which choices the stems there are will not do for (§4.8.5): each one's own plan says so. The
  // knobs have no say in it, so the defaults stand in for them.
  const hasStems = planned?.plan.separation.current !== undefined;
  const speedKey = JSON.stringify([wantHigh, asked]);
  const [separates, setSeparates] = useState<{
    key: string;
    ids: Set<string>;
  } | null>(null);
  useEffect(() => {
    if (!presets || !hasStems || busy) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      const needs = presets.map(async (p) => {
        const plan = await invoke<PrepPlan>("prep_plan", {
          projectId,
          presetId: p.id,
          params: defaultsOf(p),
          quality: wantHigh ? "high" : "standard",
          advanced: asked,
        });
        return plan.separation.action === "run" ? [p.id] : [];
      });
      // A note on a card only: the chosen one's plan reports what is wrong.
      void Promise.allSettled(needs).then((found) => {
        if (cancelled) return;
        const ids = found.flatMap((f) =>
          f.status === "fulfilled" ? f.value : [],
        );
        setSeparates({ key: speedKey, ids: new Set(ids) });
      });
    }, PLAN_DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [projectId, presets, hasStems, busy, wantHigh, asked, speedKey]);
  const needsSeparation = (id: string): boolean =>
    hasStems && separates?.key === speedKey && separates.ids.has(id);

  const notice = error && (
    <ErrorNotice
      message={error.message}
      action={{
        label: "Try again",
        run: () => {
          setError(null);
          if (error.retry) error.retry();
          else setAttempt((n) => n + 1);
        },
      }}
      report={{
        projectId,
        presetId,
        params: values,
        quality,
        error: error.message,
      }}
    />
  );

  if (!presets || !preset) {
    return (
      <>
        {notice ?? <p>Loading the choices…</p>}
        {children}
        <footer className="split-actions">
          <Fragment key="actions">{actions}</Fragment>
        </footer>
      </>
    );
  }

  const choose = (id: string): void => {
    setPicked(true);
    setPresetId(id);
    setChanges({});
    setStepEdits({});
  };
  const save = async (name: string, overwrite: boolean): Promise<void> => {
    const saved = await invoke<PrepPreset>("prep_save_custom", {
      basePresetId: preset.id,
      name,
      values: { params: values, steps: stepEdits },
      overwrite,
    });
    setChanges({});
    setStepEdits({});
    await refresh(saved.id);
  };
  const customNames = presets.filter((p) => !p.builtIn).map((p) => p.name);
  const hasStepEdits = Object.keys(stepEdits).length > 0;
  // Without steps there is nothing to tune, or to save as a Custom Prep Preset.
  const hasSteps = preset.outputs.some((o) => o.chain.length > 0);
  const run = (): void => {
    onRun({ presetId: preset.id, params: values, quality, advanced: asked });
  };
  // The stems on screen are what the settings ask for: made by the same choice at the same
  // settings, from the separation in use, with every file there. Only a plan can tell.
  const speeds = plan?.separation.current;
  const upToDate =
    plan !== null &&
    made?.presetId === preset.id &&
    made.quality === quality &&
    Object.entries(values).every(
      ([name, value]) =>
        (made.params[name] ?? preset.params?.[name]?.default) === value,
    ) &&
    (["overlap", "shifts"] as const).every(
      (name) =>
        asked?.[name] === undefined || !speeds || asked[name] === speeds[name],
    ) &&
    plan.separation.action === "reuse" &&
    plan.outputs.every((output) => output.cached);
  const retired = made?.presetId === "raw-6" && !picked && !wantHigh;
  const goesOn =
    (upToDate || retired) && !hasStepEdits && onContinue !== undefined;
  const orphan = made && !presets.some((p) => p.id === made.presetId);

  return (
    <>
      <section aria-labelledby={title} className="choose">
        <div className="choose-head">
          <h2 id={title}>{QUESTION}</h2>
          <span>You can switch any time.</span>
        </div>
        <div role="radiogroup" aria-labelledby={title} className="preset-cards">
          {inOrder(presets).map((p) => (
            <PresetCard
              key={p.id}
              preset={p}
              all={presets}
              selected={p.id === preset.id}
              inUse={p.id === made?.presetId && p.id !== preset.id}
              separates={needsSeparation(p.id)}
              onSelect={() => {
                choose(p.id);
              }}
              onChanged={() => {
                void refresh();
              }}
            />
          ))}
        </div>
        {orphan && (
          <p className="info">
            {`The stems were made with ${presetIdName(made.presetId)} · ${QUALITY_LABELS[made.quality]}, which is not in the list any more.`}
          </p>
        )}
        <LoadFailures failures={failures} />
        <details className="more">
          <summary>More options</summary>
          <div role="radiogroup" aria-label="Quality" className="choices">
            <span>Quality</span>{" "}
            <label>
              <input
                type="radio"
                name="prep-quality"
                aria-label={QUALITY_LABELS.standard}
                checked={quality === "standard"}
                onChange={() => {
                  setWantHigh(false);
                }}
              />
              {QUALITY_LABELS.standard}
            </label>{" "}
            <label>
              <input
                type="radio"
                name="prep-quality"
                aria-label={QUALITY_LABELS.high}
                checked={quality === "high"}
                onChange={() => {
                  setWantHigh(true);
                }}
              />
              {QUALITY_LABELS.high}
            </label>
          </div>
          {Object.keys(preset.params ?? {}).length > 0 && (
            <fieldset>
              <legend>{presetName(preset)} settings</legend>
              {Object.entries(preset.params ?? {}).map(([id, knob]) => (
                <Knob
                  key={`${preset.id}.${id}`}
                  id={id}
                  knob={knob}
                  value={values[id] ?? knob.default}
                  onChange={(value) => {
                    setChanges((c) => ({ ...c, [id]: value }));
                    // The knob now owns the fields it drives; an older step edit of them would lose.
                    setStepEdits((e) =>
                      withoutPointers(
                        e,
                        knob.targets.map((t) => t.pointer),
                      ),
                    );
                  }}
                />
              ))}
            </fieldset>
          )}
          {hasSteps && (
            <>
              <StepSettings
                preset={preset}
                movedKnobs={changes}
                edits={stepEdits}
                onEdit={(pointer, value) => {
                  setStepEdits((e) => ({ ...e, [pointer]: value }));
                }}
              />
              <SaveCustom existingNames={customNames} onSave={save} />
            </>
          )}
          <AdvancedSettings
            // The stems do not change with the settings, so the last plan knows them.
            current={planned?.plan.separation.current}
            value={advanced}
            onChange={setAdvanced}
          />
        </details>
        {notice}
      </section>
      {children}
      <footer className="split-actions">
        {hasStepEdits && (
          <p>
            Step changes are not applied yet. Under More options, save as a
            custom preset to use them.
          </p>
        )}
        {plan && <p aria-live="polite">{planLine(plan, preset, values)}</p>}
        {/* Keyed as above: loading the list must not remount them. */}
        <Fragment key="actions">{actions}</Fragment>
        <button
          ref={mainButton}
          type="button"
          className={primary ? "primary" : undefined}
          disabled={!goesOn && (busy || !plan || hasStepEdits)}
          onClick={goesOn ? onContinue : run}
        >
          {goesOn
            ? "Continue to Mix"
            : plan?.separation.action === "run"
              ? "Separate"
              : "Prepare"}
        </button>
      </footer>
    </>
  );
}
