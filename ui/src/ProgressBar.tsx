import { formatTimeLeft } from "./format";

/**
 * A job's progress: the bar and, in words, how far and how long. Announces nothing by itself;
 * the screen says phase changes in a live region of its own.
 */
export default function ProgressBar({
  label,
  pct,
  etaSec,
}: {
  label: string;
  /** 0 to 100. */
  pct: number;
  etaSec?: number | null;
}): React.JSX.Element {
  const words =
    etaSec == null
      ? `${String(pct)}%`
      : `${String(pct)}% · ${formatTimeLeft(etaSec)}`;
  return (
    <div className="progress">
      <progress
        aria-label={label}
        aria-valuenow={pct}
        aria-valuetext={words}
        max={100}
        value={pct}
      />
      <span className="num">{words}</span>
    </div>
  );
}
