/** Audio dropped on the Mix screen's timeline (SPEC §5.5): where, and which file. */

import { getCurrentWebview } from "@tauri-apps/api/webview";
import { useEffect, useRef, useState, type RefObject } from "react";

/**
 * Calls `onDrop` with the file and the x (CSS pixels) of a drop that lands on `area`, and says
 * whether a drag is over it. Outside Tauri (plain browser dev) there is no drag to hear.
 */
export function useLayerDrop(
  area: RefObject<HTMLElement | null>,
  onDrop: (path: string, x: number) => void,
): boolean {
  const [over, setOver] = useState(false);
  const latest = useRef(onDrop);
  useEffect(() => {
    latest.current = onDrop;
  });
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    Promise.resolve()
      .then(() =>
        getCurrentWebview().onDragDropEvent((event) => {
          const { payload } = event;
          if (payload.type === "leave") {
            setOver(false);
            return;
          }
          const box = area.current?.getBoundingClientRect();
          // The position is in physical pixels.
          const scale = window.devicePixelRatio || 1;
          const x = payload.position.x / scale;
          const y = payload.position.y / scale;
          const inside =
            !!box &&
            x >= box.left &&
            x <= box.right &&
            y >= box.top &&
            y <= box.bottom;
          setOver(inside && payload.type !== "drop");
          if (payload.type !== "drop" || !inside) return;
          const [path] = payload.paths;
          if (path !== undefined) latest.current(path, x);
        }),
      )
      .then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [area]);
  return over;
}
