import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";

/** A second guard behind the core's own redaction (SPEC §8), for when the core cannot answer. */
function redactHome(text: string): string {
  return text.replace(/\/Users\/[^/\n"':]+/g, "~");
}

/**
 * "Copy diagnostics" (SPEC §5.5): puts `report` on the clipboard, with the core's log when it
 * has one and the home folder as `~`. For any screen that shows an error.
 */
export default function CopyDiagnostics({
  report,
}: {
  report: object;
}): React.JSX.Element {
  const text = JSON.stringify(report, null, 2);
  const [bundle, setBundle] = useState<{ of: string; text: string } | null>(
    null,
  );
  const [said, setSaid] = useState("");

  // Asked for up front: WebKit only lets a click write to the clipboard straight away.
  useEffect(() => {
    let alive = true;
    invoke<string>("diagnostics_bundle", { report: text })
      .then((next) => {
        if (alive && typeof next === "string") {
          setBundle({ of: text, text: next });
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [text]);

  const copy = (): void => {
    navigator.clipboard
      .writeText(redactHome(bundle?.of === text ? bundle.text : text))
      .then(
        () => {
          setSaid("Copied.");
        },
        () => {
          setSaid("Couldn't copy.");
        },
      );
  };

  return (
    <>
      <button type="button" onClick={copy}>
        Copy diagnostics
      </button>
      <span aria-live="polite"> {said}</span>
    </>
  );
}
