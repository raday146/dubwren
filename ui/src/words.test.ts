/** The words on screen are the SPEC's (§5.1). */
import { expect, it } from "vitest";

import spec from "../../SPEC.md?raw";
import { WORDS } from "./words";

it("has every word of the SPEC §5.1 table, and no other", () => {
  const table = spec.split("| Term in this file | On screen |\n|---|---|\n")[1];
  const rows = (table?.split("\n\n")[0] ?? "").split("\n").map((row) =>
    row
      .split("|")
      .slice(1, 3)
      .map((cell) => cell.trim()),
  );
  expect(rows).toHaveLength(15);
  // "(on Export)" says where the word is, and is not part of it.
  const shown = rows.flatMap(([, word = ""]) =>
    word.replace(/ \(on .*\)$/, "").split(" / "),
  );
  expect(Object.values(WORDS).sort()).toEqual(shown.sort());
  expect(WORDS.no_drums).toBe("Music");
  expect(WORDS["drum-replace-prep"]).toBe("Replace the drums");
  expect(WORDS.autoMatch).toBe("Match to song");
});
