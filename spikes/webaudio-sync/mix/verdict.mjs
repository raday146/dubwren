// Whether a `just check-memory` run counts. A small peak says nothing when the screens show errors
// or were given a project the app does not read: they then load no audio.

/** What is wrong with the run, in words; empty for a pass. */
export function faults({ format, appFormat, errors, peakMb, limitMb }) {
  const found = [];
  if (format === undefined) found.push("the project was never opened");
  else if (format !== appFormat) {
    found.push(`the project is format ${format}, the app reads format ${appFormat}`);
  }
  for (const error of new Set(errors)) found.push(`a screen showed an error: ${error}`);
  if (!(peakMb > 0)) found.push("no memory peak was read");
  else if (peakMb > limitMb) found.push(`the peak, ${peakMb} MB, is over ${limitMb} MB`);
  return found;
}
