import CopyDiagnostics from "./CopyDiagnostics";
import { RANK, usePrimary } from "./primary";

/**
 * An error as SPEC §5.5 asks: a sentence, one primary action and "Copy diagnostics". The
 * engine's own output, if any, stays behind "Details". Where the screen has several errors,
 * only the one of lowest `rank` keeps its action primary.
 */
export default function ErrorNotice({
  message,
  action,
  report,
  details,
  rank = RANK.error,
}: {
  message: string;
  action: {
    label: string;
    run: () => void;
    disabled?: boolean;
    /** The id of what says why it is disabled. */
    describedBy?: string;
  };
  /** What "Copy diagnostics" sends along. */
  report: object;
  details?: string | null;
  rank?: number;
}): React.JSX.Element {
  const primary = usePrimary(rank);
  return (
    <div>
      <p role="alert">{message}</p>
      <button
        type="button"
        className={primary ? "primary" : undefined}
        disabled={action.disabled}
        aria-describedby={action.describedBy}
        onClick={action.run}
      >
        {action.label}
      </button>
      <CopyDiagnostics report={report} />
      {details && (
        <details>
          <summary>Details</summary>
          <pre>{details}</pre>
        </details>
      )}
    </div>
  );
}
