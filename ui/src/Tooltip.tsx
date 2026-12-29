/**
 * The app's one tooltip, for whatever has `tip()` on it: on hover and on keyboard focus,
 * gone with Esc, can be hovered itself, and never over its own control. A screen reader gets the
 * same texts as the controls' descriptions, from the hidden list, whether it shows or not.
 */

import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { TIPS, type TipKey } from "./tips";

const SHOW_MS = 400;
/** Long enough to cross the gap onto the tooltip. */
const HIDE_MS = 200;
const GAP = 6;
const EDGE = 8;

interface Shown {
  anchor: HTMLElement;
  key: TipKey;
}

const anchorOf = (target: EventTarget | null): HTMLElement | null =>
  target instanceof Element ? target.closest<HTMLElement>("[data-tip]") : null;

export default function Tooltip(): React.JSX.Element {
  const [shown, setShown] = useState<Shown | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const now = useRef<Shown | null>(null);
  useEffect(() => {
    now.current = shown;
  }, [shown]);

  useEffect(() => {
    let timer: number | undefined;
    let keyboard = false;
    const set = (anchor: HTMLElement | null): void => {
      window.clearTimeout(timer);
      const next = anchor
        ? { anchor, key: anchor.dataset.tip as TipKey }
        : null;
      now.current = next;
      setShown(next);
    };
    const later = (anchor: HTMLElement | null, ms: number): void => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        set(anchor);
      }, ms);
    };
    const on = {
      pointerover: ({ target }: Event): void => {
        const anchor = anchorOf(target);
        const own = box.current?.contains(target as Node);
        if (own || (anchor && anchor === now.current?.anchor)) {
          window.clearTimeout(timer);
        } else if (anchor) {
          later(anchor, SHOW_MS);
        } else if (now.current) {
          later(null, HIDE_MS);
        } else {
          window.clearTimeout(timer);
        }
      },
      pointerdown: ({ target }: Event): void => {
        keyboard = false;
        if (!box.current?.contains(target as Node)) set(null);
      },
      focusin: ({ target }: Event): void => {
        if (keyboard) set(anchorOf(target));
      },
      focusout: (): void => {
        if (keyboard) set(null);
      },
      keydown: (event: Event): void => {
        keyboard = true;
        if ((event as KeyboardEvent).key !== "Escape" || !now.current) return;
        // The tooltip's Esc alone: nothing else closes with it.
        event.preventDefault();
        event.stopPropagation();
        set(null);
      },
      scroll: (): void => {
        set(null);
      },
    };
    const all = Object.entries(on);
    for (const [type, run] of all) window.addEventListener(type, run, true);
    return () => {
      window.clearTimeout(timer);
      for (const [type, run] of all) {
        window.removeEventListener(type, run, true);
      }
    };
  }, []);

  // Under its control, or over it where there is no room under; never on it.
  useLayoutEffect(() => {
    const tooltip = box.current;
    if (!shown || !tooltip) return;
    const at = shown.anchor.getBoundingClientRect();
    const { offsetWidth: width, offsetHeight: height } = tooltip;
    const under = at.bottom + GAP;
    const top =
      under + height > window.innerHeight ? at.top - GAP - height : under;
    const centred = at.left + at.width / 2 - width / 2;
    const left = Math.max(
      EDGE,
      Math.min(centred, window.innerWidth - width - EDGE),
    );
    tooltip.style.top = `${String(top)}px`;
    tooltip.style.left = `${String(left)}px`;
    // A control that goes away takes its tooltip with it.
    const gone = new MutationObserver(() => {
      if (!shown.anchor.isConnected) setShown(null);
    });
    gone.observe(document.body, { subtree: true, childList: true });
    return () => {
      gone.disconnect();
    };
  }, [shown]);

  return (
    <>
      {shown && (
        <div ref={box} role="tooltip" className="tooltip">
          {TIPS[shown.key]}
        </div>
      )}
      <div hidden>
        {Object.entries(TIPS).map(([key, text]) => (
          <span key={key} id={`tip-${key}`}>
            {text}
          </span>
        ))}
      </div>
    </>
  );
}
