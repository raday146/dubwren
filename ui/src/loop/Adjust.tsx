/** "Adjust" on a row (SPEC §5.3): a button that opens the row's controls right under it. */

import { useState } from "react";

/**
 * Whether the controls are open. Something that needs attention opens them, once: the user can
 * close them, and they stay open when it is settled. `attention` is compared by identity.
 */
export function useAdjust(attention: unknown): {
  open: boolean;
  toggle: () => void;
} {
  const [open, setOpen] = useState(false);
  const [seen, setSeen] = useState<unknown>(null);
  if (attention !== seen) {
    setSeen(attention);
    if (attention !== null) setOpen(true);
  }
  return {
    open,
    toggle: () => {
      setOpen(!open);
    },
  };
}

export function AdjustButton({
  name,
  open,
  panel,
  onToggle,
}: {
  /** The row's name. */
  name: string;
  open: boolean;
  /** The id of what it opens. */
  panel: string;
  onToggle: () => void;
}): React.JSX.Element {
  return (
    <button
      type="button"
      className="adjust"
      aria-label={`Adjust ${name}`}
      aria-expanded={open}
      aria-controls={open ? panel : undefined}
      onClick={onToggle}
    >
      Adjust
    </button>
  );
}
