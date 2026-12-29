/** "A", "A and B", "A, B and C". */
function list(names: string[]): string {
  return names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;
}

/** Tracks on Solo leave all others out of the finished song (SPEC §5.3), so Master and Export say so. */
export default function SoloNote({
  names,
  what,
  onOpenMix,
}: {
  names: string[];
  /** What happens to only these tracks. */
  what: "mastered" | "exported";
  onOpenMix: () => void;
}): React.JSX.Element | null {
  if (names.length === 0) return null;
  const many = names.length > 1;
  return (
    <div className="fit-note solo-note">
      <p className="warning">
        Only {list(names)} {many ? "are" : "is"} {what}, because{" "}
        {many ? "they are" : "it is"} on Solo in Mix.
      </p>
      <button type="button" onClick={onOpenMix}>
        Open Mix
      </button>
    </div>
  );
}
