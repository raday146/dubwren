---
status: superseded by ADR-0021
---

# A bundled uv provisions the app-managed Demucs env

The app ships the `uv` binary and uses it to install a private CPython 3.12, create the venv and sync a per-platform lock file. uv can install Python itself, which removes "no Python on this Mac" as a failure mode, and locked installs make the env reproducible. Python 3.12 satisfies Demucs (≥ 3.10) and Intel Macs (≤ 3.12). Upgrading Demucs means a new lock and a new env folder side by side. SPEC §0.1, §2.6.
