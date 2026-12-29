import { useEffect, useId, useRef } from "react";

import type { MixLoss } from "./mixLoss";

/** Asked before a run that would reset part of the mix (SPEC §5.3): what would be lost. */
export default function SwitchDialog({
  name,
  again,
  loss,
  onCancel,
  onSwitch,
}: {
  /** The choice to run. */
  name: string;
  /** It is the one in use already. */
  again: boolean;
  loss: MixLoss;
  onCancel: () => void;
  onSwitch: () => void;
}): React.JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const text = useId();
  // `showModal` makes the page behind inert, and focuses the first button: Cancel.
  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      role="alertdialog"
      aria-modal="true"
      aria-labelledby={title}
      aria-describedby={text}
      onCancel={(event) => {
        // Esc: closed by React, like the button.
        event.preventDefault();
        onCancel();
      }}
    >
      <h3 id={title}>
        {again ? `Prepare ${name} again?` : `Switch to ${name}?`}
      </h3>
      <div id={text}>
        {loss.rows.length > 0 && (
          <>
            <p>It has no row for these, so what you set on them is lost:</p>
            <ul>
              {loss.rows.map((row) => (
                <li key={row.name}>
                  {row.name}: {row.settings.join(", ")}
                </li>
              ))}
            </ul>
          </>
        )}
        {loss.toPrep.length > 0 && (
          <p>These go back from Raw to Prep: {loss.toPrep.join(", ")}.</p>
        )}
        <p>The rest of the mix stays. You can&apos;t undo this.</p>
      </div>
      <div className="dialog-buttons">
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="danger" onClick={onSwitch}>
          {again ? "Prepare again" : "Switch"}
        </button>
      </div>
    </dialog>
  );
}
