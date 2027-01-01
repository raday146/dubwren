import { convertFileSrc } from "@tauri-apps/api/core";
import { useEffect, useRef } from "react";

import { displayLevel } from "./dbScale";
import { clamp, UNIT } from "./mix/rules";
import { columnsFor, parsePeaks, pickLevel, tilePeaks } from "./peaks";
import type { TrackFile } from "./prep/types";
import type { Transport } from "./usePlayback";

/** The size drawn when the canvas is not laid out yet (a hidden screen). */
const WIDTH = 800;
const BAND_HEIGHT = 32;
/** Draws a channel's columns as vertical bars around the band's centre line. */
function drawBand(
  g: CanvasRenderingContext2D,
  columns: Float32Array,
  top: number,
  band: number,
): void {
  const mid = top + band / 2;
  for (let x = 0; x < columns.length / 2; x++) {
    const lo = displayLevel(columns[x * 2] ?? 0);
    const hi = displayLevel(columns[x * 2 + 1] ?? 0);
    const y0 = mid - (hi * band) / 2;
    const height = Math.max(1, ((hi - lo) * band) / 2);
    g.fillRect(x, y0, 1, height);
  }
}

/** One canvas pixel per device pixel of the size it is shown at, so it stays sharp on Retina. */
function deviceSize(
  el: HTMLCanvasElement,
  channels: number,
): { width: number; height: number } {
  const scale = window.devicePixelRatio || 1;
  return {
    width: Math.round((el.clientWidth || WIDTH) * scale),
    height: Math.round((el.clientHeight || channels * BAND_HEIGHT) * scale),
  };
}

function draw(el: HTMLCanvasElement, channels: Float32Array[]): void {
  // A software canvas: WKWebView shows a GPU one blank once it is redrawn after a resize.
  const g = el.getContext("2d", { willReadFrequently: true });
  if (!g) return;
  const { width, height } = deviceSize(el, channels.length);
  // Setting the size also clears the canvas.
  el.width = width;
  el.height = height;
  // The theme picks the colour (a stem row has its stem's, §5.4).
  g.fillStyle = getComputedStyle(el).color;
  const band = height / channels.length;
  channels.forEach((pairs, channel) => {
    drawBand(g, columnsFor(pairs, width), channel * band, band);
  });
}

/**
 * Fetches only the one peak file that suits the canvas width; never the audio. With a
 * transport, the playhead lies over the drawing, so moving it repaints no bars.
 */
export function Waveform({
  track,
  name = track.name,
  transport,
  span,
}: {
  track: TrackFile;
  /** What a screen reader calls it. */
  name?: string;
  transport?: Transport | null;
  /** The file sits on the timeline at `offsetSec` for `lengthSec` (an aux layer), not all of it. */
  span?: {
    offsetSec: number;
    lengthSec: number;
    /** It goes round this part of the file meanwhile, `fromSec` into it at first. */
    loop?: { fromSec: number; startSec: number; periodSec: number };
  };
}): React.JSX.Element {
  const canvas = useRef<HTMLCanvasElement>(null);
  const spanned = span !== undefined;
  const offsetSec = span?.offsetSec ?? 0;
  const lengthSec = span?.lengthSec ?? 0;
  const { fromSec = 0, startSec = 0, periodSec = 0 } = span?.loop ?? {};
  // A loop's repeats may be far longer than its file; 0 without one.
  const loopedSec = periodSec > 0 ? lengthSec : 0;
  const overlay = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = overlay.current;
    if (!el || !transport) return;
    const unwatch = transport.watch((seconds) => {
      // Nothing has been played at the start: the whole drawing keeps its colour.
      const raw = spanned
        ? (seconds - offsetSec) / lengthSec
        : seconds / transport.duration;
      // Played out: nothing left to dim. Not reached yet: the line is elsewhere, the veil is not.
      el.hidden = seconds <= 0 || (spanned && raw >= 1);
      el.style.borderLeftColor = spanned && raw < 0 ? "transparent" : "";
      const at = clamp(raw, UNIT);
      el.style.transform = `translateX(${String(at * 100)}%)`;
    });
    return () => {
      unwatch();
      el.hidden = true;
    };
  }, [transport, spanned, offsetSec, lengthSec]);

  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    let cancelled = false;
    let observer: ResizeObserver | undefined;
    const frames = loopedSec * track.sampleRate || track.frames;
    const level = pickLevel(
      frames,
      deviceSize(el, track.channels).width,
      track.peaks.map((p) => p.spp),
    );
    const file = track.peaks.find((p) => p.spp === level);
    if (!file) return;
    void fetch(convertFileSrc(file.path))
      .then((response) => response.arrayBuffer())
      .then((bytes) => {
        if (cancelled) return;
        const pairsIn = (sec: number): number =>
          (sec * track.sampleRate) / level;
        let channels = parsePeaks(bytes, track.channels);
        if (loopedSec > 0) {
          const loop = {
            from: pairsIn(fromSec),
            start: pairsIn(startSec),
            period: pairsIn(periodSec),
          };
          const count = Math.ceil(pairsIn(loopedSec));
          channels = channels.map((pairs) => tilePeaks(pairs, count, loop));
        }
        draw(el, channels);
        // A resized window, or a hidden screen coming back, needs a new drawing.
        if (typeof ResizeObserver !== "undefined") {
          observer = new ResizeObserver(() => {
            draw(el, channels);
          });
          observer.observe(el);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      observer?.disconnect();
    };
  }, [track, loopedSec, fromSec, startSec, periodSec]);

  return (
    <div
      className="wave"
      data-seek={transport ? true : undefined}
      onClick={(event) => {
        if (!transport) return;
        const box = event.currentTarget.getBoundingClientRect();
        const at = (event.clientX - box.left) / box.width;
        const frac = clamp(at, UNIT);
        transport.seek(
          spanned ? offsetSec + frac * lengthSec : frac * transport.duration,
        );
      }}
    >
      <canvas ref={canvas} role="img" aria-label={`${name} waveform`} />
      <div ref={overlay} className="playhead" aria-hidden="true" hidden />
    </div>
  );
}
