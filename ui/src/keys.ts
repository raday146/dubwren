/** Shared rules of the app's keyboard shortcuts (SPEC §5.5). */

import { useEffect } from "react";

/** Where Space and Enter already mean something. A slider is not one: they do nothing to it. */
const OWNS_KEY =
  'button, a[href], input:not([type="range"]), select, textarea, summary, [contenteditable]';

/** Where a letter is typing. */
export const TEXT_FIELD =
  'input:not([type="range"], [type="radio"], [type="checkbox"]), textarea, [contenteditable]';

export const DIALOG = '[role="dialog"], [role="alertdialog"]';

/** The letter a key stands for: the layout's own, or the key's place on a non-Latin layout. */
export function letterOf({ key, code }: KeyboardEvent): string {
  return (/^[a-z]$/i.test(key) ? key : code.replace(/^Key/, "")).toLowerCase();
}

/** Nothing acts behind a dialog, even once the focus has fallen back to the page. */
export function dialogOpen(): boolean {
  const dialogs = document.querySelectorAll(DIALOG);
  return [...dialogs].some((d) => !d.closest("[hidden]"));
}

/**
 * Space is play/pause, Enter returns to the start, M and S mute and solo the focused track
 * (the element with `data-track` around the focus): on the screen that shows.
 */
export function useTransportKeys({
  active,
  toggle,
  rewind,
  mute,
  solo,
}: {
  active: boolean;
  toggle: () => void;
  rewind: () => void;
  mute: (id: string) => void;
  solo: (id: string) => void;
}): void {
  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.repeat) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
        return;
      }
      if (dialogOpen()) return;
      const target = event.target instanceof Element ? event.target : null;
      const letter = letterOf(event);
      if (letter === "m" || letter === "s") {
        if (target?.closest(TEXT_FIELD)) return;
        const id = target?.closest("[data-track]")?.getAttribute("data-track");
        if (!id) return;
        event.preventDefault();
        if (letter === "m") mute(id);
        else solo(id);
        return;
      }
      if (target?.closest(OWNS_KEY)) return;
      if (event.code === "Space") toggle();
      else if (event.key === "Enter") rewind();
      else return;
      event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  });
}
