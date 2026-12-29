import { useEffect } from "react";

import { dialogOpen, letterOf, TEXT_FIELD } from "../keys";

/** `⇧M` (SPEC §5.5): `add` runs, unless a text field, a dialog or a held key says otherwise. */
export function useAddSectionKey(add: () => void): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.repeat || !event.shiftKey || letterOf(event) !== "m") return;
      if (event.metaKey || event.ctrlKey || event.altKey || dialogOpen())
        return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest(TEXT_FIELD)) return;
      event.preventDefault();
      add();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  });
}
