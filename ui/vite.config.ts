/// <reference types="vitest/config" />
/// <reference types="node" />
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

// Tauri's devUrl (src-tauri/tauri.conf.json) must match this port.
// Tauri does not apply `app.security.csp` to a devUrl page, so `tauri dev` gets its policy from the
// dev server: the production policy plus what Vite needs (its HMR websocket, the inline preamble
// that @vitejs/plugin-react injects, and the <style> tags it serves CSS as).
// Keep the rest in sync with `csp` in tauri.conf.json.
const devCsp = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "connect-src ipc: asset: ws://localhost:1420",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

// The glue compressor's WASM (`just build-wasm`) as a module of its own bytes: the app's CSP lets
// neither a fetch of an asset nor a data: URL through (§8), and the worklet has no fetch.
const KERNELS = "../target/wasm32-unknown-unknown/release/dsp_kernels.wasm"; // from this file
export function dspKernels(): Plugin {
  const id = "virtual:dsp-kernels";
  let building = false;
  let file = "";
  return {
    name: "dsp-kernels",
    configResolved: (config) => {
      building = config.command === "build";
      file = fileURLToPath(new URL(KERNELS, import.meta.url));
    },
    resolveId: (source) => (source === id ? `\0${id}` : null),
    load(source) {
      if (source !== `\0${id}`) return null;
      if (!existsSync(file)) {
        // A release without the compressor must not ship by accident; dev and tests run without.
        if (building)
          throw new Error(
            "dsp_kernels.wasm is missing: run `just build-wasm`.",
          );
        return "export default null;";
      }
      this.addWatchFile(file);
      const base64 = readFileSync(file).toString("base64");
      return `export default Uint8Array.from(atob("${base64}"), (c) => c.charCodeAt(0));`;
    },
  };
}

// Vite answers a conditional request for an unchanged file with a bare 304, and the webview then keeps
// the copy it cached with the policy that came with it, however old (WebKit does not take a CSP
// from a 304 either). So the dev server never sees the condition and always sends today's policy.
function alwaysSendPolicy(): Plugin {
  return {
    name: "always-send-policy",
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        delete req.headers["if-none-match"];
        next();
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), dspKernels(), alwaysSendPolicy()],
  clearScreen: false,
  // The production CSP has no `data:` source, so a small font or the meter worklet must stay a
  // file, not be inlined.
  build: { assetsInlineLimit: 0 },
  server: {
    port: 1420,
    strictPort: true,
    headers: { "Content-Security-Policy": devCsp },
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test-setup.ts"],
    // Vitest blanks stylesheets by default; the theme test reads this one.
    css: { include: [/theme\.css/] },
  },
});
