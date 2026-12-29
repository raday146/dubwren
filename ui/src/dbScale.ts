/** The display dB scale that the waveforms and the level meters share. */

/** The quietest level still given any height. Raise the number's size to lift quiet stems more. */
export const FLOOR_DB = -48;

/** A linear amplitude in dBFS; its sign does not matter. */
export function db(amplitude: number): number {
  return 20 * Math.log10(Math.abs(amplitude));
}

/** A sample's height on a dB scale (-1..1), so quiet stems are readable. Display only. */
export function displayLevel(sample: number): number {
  return (
    Math.sign(sample) * Math.min(1, Math.max(0, 1 - db(sample) / FLOOR_DB))
  );
}
