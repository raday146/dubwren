/**
 * Audio tests in headless Chromium (SPEC §7): what jsdom has no Web Audio for. They render the
 * mixer's graph in an `OfflineAudioContext`. `just test-audio` runs them.
 */
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  // Not `*.test.ts`: those are Vitest's.
  testMatch: "**/*.audio.ts",
  use: {
    baseURL: "http://localhost:1421",
    // The page is the dev server's, with its app CSP; the tests only need its modules.
    bypassCSP: true,
  },
  webServer: {
    command: "vite --port 1421",
    url: "http://localhost:1421/e2e/blank.html",
  },
});
