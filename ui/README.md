# ui

React 19 + TypeScript + Vite frontend: onboarding, Split, Studio (mixer) and Master screens, Web Audio playback.

Implements: SPEC.md §2.5, §4.4, §5. See the root SPEC.md.

The dev panel (stubbed onboarding events) is off unless you ask for it: `VITE_DUBWREN_DEV_PANEL=1 npm run tauri dev`. A packaged build never shows it.

Audio tests (`e2e/*.audio.ts`) render the mix graph in headless Chromium: `just test-audio`, after `npx playwright install --only-shell chromium` here once. `just check-memory` measures the M2 memory ceiling in the real webview.
