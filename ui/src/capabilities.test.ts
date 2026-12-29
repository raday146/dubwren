/** What the webview may ask of Tauri's plugins (SPEC §8, least privilege). */
import { expect, it } from "vitest";

const capabilities = import.meta.glob<{ permissions: string[] }>(
  "../../src-tauri/capabilities/*.json",
  { eager: true, import: "default" },
);

it("lets the dialog plugin open a file, and nothing else", () => {
  const granted = Object.values(capabilities).flatMap((c) => c.permissions);
  expect(granted.filter((p) => p.startsWith("dialog:"))).toEqual([
    "dialog:allow-open",
  ]);
});
