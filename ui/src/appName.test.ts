/** The app's name on screen comes from one constant (SPEC §5.1). */
import { expect, it } from "vitest";

import tauri from "../../src-tauri/tauri.conf.json";
import html from "../index.html?raw";
import { APP_NAME, APP_VERSION } from "./appName";

const sources = import.meta.glob<string>(
  ["./**/*.{ts,tsx}", "!./**/*.test.*", "!./test-setup.ts"],
  { eager: true, query: "?raw", import: "default" },
);

it("is the app's productName", () => {
  expect(APP_NAME).toBe("Dubwren");
  expect(APP_VERSION).toBe(tauri.version);
});

it("is spelled out nowhere in the interface", () => {
  expect(Object.keys(sources).length).toBeGreaterThan(50);
  const spelled = Object.entries({ ...sources, "index.html": html }).flatMap(
    ([file, text]) =>
      text
        // Comments are not on screen: they may name folders and the like.
        .replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "")
        .split("\n")
        .filter((line) => /Dubwren/.test(line))
        .map((line) => `${file}: ${line.trim()}`),
  );
  expect(spelled).toEqual([]);
});
