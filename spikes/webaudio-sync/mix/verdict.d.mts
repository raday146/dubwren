export function faults(run: {
  format: number | undefined;
  appFormat: number;
  errors: readonly string[];
  peakMb: number;
  limitMb: number;
}): string[];
