import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { generate, schemaPath } from "../scripts/gen-schema.mjs";

describe.each(["prep-preset", "project"])("%s.schema.json", (name) => {
  it("is exactly what the TypeScript types generate (run `npm run gen -w @dubwren/contracts`)", () => {
    expect(readFileSync(schemaPath(name), "utf8")).toBe(generate(name));
  });
});
