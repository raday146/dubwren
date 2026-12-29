// The app's Mix screen, with `invoke` answered by `core.ts` instead of the app's core.
import { fileURLToPath } from "node:url";

import { dspKernels } from "../../../ui/vite.config";

const here = (path: string): string =>
  fileURLToPath(new URL(path, import.meta.url));

export default {
  root: here("."),
  base: "./",
  plugins: [dspKernels()],
  // The screen's memory readout, which release builds leave out.
  define: { "import.meta.env.DEV": "true" },
  build: {
    outDir: here("../out/dist"),
    emptyOutDir: true,
    assetsInlineLimit: 0,
  },
  resolve: {
    alias: [
      { find: /^@tauri-apps\/api\/core$/, replacement: here("core.ts") },
      { find: /^@tauri-apps\/api\/event$/, replacement: here("event.ts") },
    ],
  },
};
