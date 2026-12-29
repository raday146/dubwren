/** What the live graph's modules share for setting an `AudioParam` (SPEC §4.8.13). */

/** Every change of a parameter while playing ramps over this long. */
export const RAMP_SEC = 0.01;

/**
 * How far ahead of `currentTime` a ramp starts. The audio thread can take a change a few 128-frame
 * blocks (2.9 ms each) after the page read the clock; a ramp that had started by then would be
 * heard from its middle, as a jump. A change taken even later than this still jumps.
 */
export const RAMP_LEAD_SEC = 0.02;

/** dB to a linear gain. */
export const toGain = (db: number): number => 10 ** (db / 20);

interface Ramp {
  from: number;
  to: number;
  start: number;
  end: number;
}

/** The last ramp each parameter was given. */
const ramps = new WeakMap<AudioParam, Ramp>();

/** Where `ramp` is at `time`, which is not before its start. */
function valueAt({ from, to, start, end }: Ramp, time: number): number {
  return time >= end
    ? to
    : from + ((to - from) * (time - start)) / (end - start);
}

/**
 * Sets a parameter outright, or ramps to it and ends exactly on it (unlike `setTargetAtTime`). A
 * ramp starts `RAMP_LEAD_SEC` from now, at the value that is heard then: an earlier ramp plays on
 * until that moment. It takes `seconds`.
 */
export function ramp(
  ctx: BaseAudioContext,
  param: AudioParam,
  value: number,
  fresh: boolean,
  seconds = RAMP_SEC,
): void {
  if (fresh) {
    param.value = value;
    ramps.delete(param);
    return;
  }
  const start = ctx.currentTime + RAMP_LEAD_SEC;
  const end = start + seconds;
  const last = ramps.get(param);
  // Worked out, not read: `param.value` is what is heard now, not at `start`.
  const from = last ? valueAt(last, start) : param.value;
  if (last && start < last.end) {
    // A point on the ramp under way, before its end is taken out: the line up to `start` stays the
    // same at every moment the audio thread may look.
    param.linearRampToValueAtTime(from, start);
    param.cancelScheduledValues(last.end);
  } else {
    param.setValueAtTime(from, start);
  }
  param.linearRampToValueAtTime(value, end);
  ramps.set(param, { from, to: value, start, end });
}
