import { expect, it } from "vitest";

import tauri from "../../src-tauri/tauri.conf.json";
import config from "../vite.config";

const policy = String(config.server?.headers?.["Content-Security-Policy"]);

/** The sources of one directive of a policy. */
function sources(csp: string, directive: string): string[] {
  const found = csp.split("; ").find((d) => d.startsWith(`${directive} `));
  return found?.split(" ").slice(1) ?? [];
}

it("the `tauri dev` policy lets Vite inject stylesheets", () => {
  // Vite dev serves CSS as inline <style> tags; without this the app has no styles at all,
  // so pressed Solo/Mute/Raw/Prep buttons look the same as unpressed ones.
  expect(policy).toContain("style-src 'self' 'unsafe-inline'");
});

it("the `tauri dev` scripts are the packaged app's plus Vite's inline ones", () => {
  const packaged = sources(tauri.app.security.csp, "script-src");
  expect(packaged).toEqual(["'self'", "'wasm-unsafe-eval'"]);
  expect(sources(policy, "script-src").sort()).toEqual(
    [...packaged, "'unsafe-inline'"].sort(),
  );
});
