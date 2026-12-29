---
status: accepted
---

# The separation engine and its weights are inside the app

Python, PyTorch, Demucs 4.1.0 and the weights of `htdemucs` and `htdemucs_ft` ship in the bundle, read-only, and are the only engine. The app works offline as soon as it opens: the maintainer chose that over a small download. It replaces discovery, probe, binding, installer, consent and weight downloads (ADR-0006, and the outside env of ADR-0005). The subprocess and the splitter interface stay (SPEC §2.6, §2.8).

No license was granted for the weights. The maintainer accepts that risk (SPEC §6 R6); it is an accepted risk, not a permission.

## Consequences

- The app is about 1.3 GB, a compressed disk image about 810 MB.
- A new Demucs or torch means a new app, and about 210 nested binaries are signed with each release.
- The build fetches from official sources at pinned versions and checksums (`scripts/fetch-splitter.sh`); nothing of it is in git.
- torch is 2.15.0: the stems are byte-identical to the earlier engine's on the maintainer's Mac.
- Engines and models already on a user's Mac are left alone, including the gigabytes the old installer made.
