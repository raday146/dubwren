import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";

import { parseLoudness, type Curve } from "./loudness";

/**
 * The loudness lane's curve of the project's conformed source (§4.4.7), asked for once the lane
 * is wanted, and kept after that.
 */
export function useLoudnessCurve(
  projectId: string,
  wanted: boolean,
): { curve: Curve | null; error: string | null } {
  const [state, setState] = useState<{
    projectId: string;
    curve: Curve | null;
    error: string | null;
  }>({ projectId, curve: null, error: null });

  useEffect(() => {
    if (!wanted) return;
    let cancelled = false;
    invoke<{ file: string; hopMs: number; windowMs: number }>(
      "loudness_curve",
      { projectId },
    )
      .then(async (info) => {
        const response = await fetch(convertFileSrc(info.file));
        const values = parseLoudness(await response.arrayBuffer());
        if (cancelled) return;
        setState({
          projectId,
          curve: { values, hopMs: info.hopMs, windowMs: info.windowMs },
          error: null,
        });
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setState({ projectId, curve: null, error: String(err) });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, wanted]);

  // Another project's curve is not this one's.
  return state.projectId === projectId
    ? { curve: state.curve, error: state.error }
    : { curve: null, error: null };
}
