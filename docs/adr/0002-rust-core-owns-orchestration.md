---
status: accepted
---

# The Rust core owns setup, jobs and process supervision

Rust in the Tauri core owns pre-flight, the onboarding state machine, the installer, the job queue, Demucs and engine process supervision, and project file I/O. These have to work before any Python exists on the machine, so they can't live in the Python engine. The UI only renders the state that core emits. SPEC §0.1, §2.3, §3.1.
