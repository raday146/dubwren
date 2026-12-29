import { invoke } from "@tauri-apps/api/core";
import { useState } from "react";

import ErrorNotice from "../ErrorNotice";
import { presetName } from "../words";
import type { CustomFailure, PrepPreset } from "./types";

/** "Based on Replace the drums 1.0.0 · newer version available" (information only). */
export function basedOnLine(
  preset: PrepPreset,
  all: PrepPreset[],
): string | null {
  if (!preset.basedOn) return null;
  const parent = all.find((p) => p.id === preset.basedOn?.id);
  const name = parent ? presetName(parent) : preset.basedOn.id;
  const newer = parent && parent.version !== preset.basedOn.version;
  return `Based on ${name} ${preset.basedOn.version}${newer ? " · newer version available" : ""}`;
}

/** "Save as Custom…": a name, and a confirmation before saving over a name. */
export function SaveCustom({
  existingNames,
  onSave,
}: {
  existingNames: string[];
  onSave: (name: string, overwrite: boolean) => Promise<void>;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => {
          setOpen(true);
        }}
      >
        Save as Custom…
      </button>
    );
  }
  const trimmed = name.trim();
  const taken = existingNames.some(
    (n) => n.toLowerCase() === trimmed.toLowerCase(),
  );
  const close = (): void => {
    setOpen(false);
    setName("");
    setConfirming(false);
    setError(null);
  };
  const save = (): void => {
    if (trimmed === "") return;
    if (taken && !confirming) {
      setConfirming(true);
      return;
    }
    setError(null);
    onSave(trimmed, confirming).then(close, (err: unknown) => {
      setError(String(err));
    });
  };
  return (
    <div>
      <label>
        Name{" "}
        <input
          type="text"
          aria-label="Name"
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            setConfirming(false);
          }}
        />
      </label>{" "}
      {confirming ? (
        <>
          <span>
            A custom preset named “{trimmed}” already exists. Replace it? Its
            version goes up by one patch.
          </span>{" "}
          <button type="button" onClick={save}>
            Replace
          </button>
        </>
      ) : (
        <button type="button" disabled={trimmed === ""} onClick={save}>
          Save
        </button>
      )}{" "}
      <button type="button" onClick={close}>
        Cancel
      </button>
      {error && (
        <ErrorNotice
          message={error}
          action={{ label: "Try again", run: save }}
          report={{ presetName: trimmed, error }}
        />
      )}
    </div>
  );
}

/** The buttons on a custom card: Rename… and Delete…, which asks first. */
export function CardActions({
  preset,
  onChanged,
}: {
  preset: PrepPreset;
  onChanged: () => void;
}): React.JSX.Element {
  const [mode, setMode] = useState<"rename" | "delete" | null>(null);
  const [name, setName] = useState(preset.name);
  const [failed, setFailed] = useState<{
    message: string;
    retry: () => void;
  } | null>(null);

  const run = (command: string, args: Record<string, unknown>): void => {
    setFailed(null);
    invoke(command, args).then(
      () => {
        setMode(null);
        onChanged();
      },
      (err: unknown) => {
        setFailed({
          message: String(err),
          retry: () => {
            run(command, args);
          },
        });
      },
    );
  };
  const giveUp = (): void => {
    setMode(null);
    setFailed(null);
  };
  const choose = (next: "rename" | "delete"): void => {
    setFailed(null);
    setMode(next);
  };
  return (
    <span className="card-actions">
      {mode === null && (
        <>
          <button
            type="button"
            aria-label={`Rename ${preset.name}`}
            onClick={() => {
              choose("rename");
            }}
          >
            Rename…
          </button>
          <button
            type="button"
            aria-label={`Delete ${preset.name}`}
            onClick={() => {
              choose("delete");
            }}
          >
            Delete…
          </button>
        </>
      )}
      {mode === "rename" && (
        <span>
          <input
            type="text"
            aria-label="New name"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
            }}
          />
          <button
            type="button"
            disabled={name.trim() === ""}
            onClick={() => {
              run("prep_rename_custom", { id: preset.id, name: name.trim() });
            }}
          >
            Rename
          </button>
          <button type="button" onClick={giveUp}>
            Cancel
          </button>
        </span>
      )}
      {mode === "delete" && (
        <span>
          Delete “{preset.name}”? Prepped files in your projects are kept.
          <button
            type="button"
            onClick={() => {
              run("prep_delete_custom", { id: preset.id });
            }}
          >
            Delete
          </button>
          <button type="button" onClick={giveUp}>
            Cancel
          </button>
        </span>
      )}
      {failed && (
        <ErrorNotice
          message={failed.message}
          action={{ label: "Try again", run: failed.retry }}
          report={{ presetId: preset.id, error: failed.message }}
        />
      )}
    </span>
  );
}

/** Files that failed their load-time check, with the reason (SPEC §4.8.12 "Loading & safety"). */
export function LoadFailures({
  failures,
}: {
  failures: CustomFailure[];
}): React.JSX.Element | null {
  if (failures.length === 0) return null;
  return (
    <section aria-label="Couldn't load">
      <ul>
        {failures.map((f) => (
          <li key={f.file}>
            <strong>{f.file}</strong> Couldn't load: {f.reason}{" "}
            <button
              type="button"
              onClick={() => {
                invoke("prep_reveal_custom", { file: f.file }).catch(
                  () => undefined,
                );
              }}
            >
              Reveal in Finder
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
