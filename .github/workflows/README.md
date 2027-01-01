# .github/workflows

- `ci.yml`: the checks of every pull request.
- `ffmpeg.yml`: builds our own ffmpeg; publishes it only when started by hand on `main`.

Implements: SPEC.md §2.7. See the root SPEC.md.

`release.yml` makes the DMG, started by hand, or by a tag `v*` that also makes a draft release.
