---
status: accepted
---

# Tauri 2 + React as the app shell

The desktop shell is Tauri 2 with a React 19 + TypeScript UI. Most of the product is process orchestration plus a UI: Rust handles the orchestration well, and the OS webview keeps the shell around 10–20 MB instead of bundling Chromium. SPEC §0.1, §2.1.

## Considered Options

- **Electron:** the same Chromium Web Audio on every OS, but ~150 MB+ and heavy on RAM. The risk that WKWebView's Web Audio differs is handled by Spike S1, with native `cpal` playback as the fallback.
- **Rust-only DSP:** we would have to write the offline DSP ourselves instead of using the Python ecosystem.
- **Native Swift:** macOS only, and a new stack to learn.

## Consequences

`tauri-driver` E2E testing doesn't run on macOS. macOS UI tests run in a browser against a mocked IPC layer, and full-stack E2E runs on Linux CI.
