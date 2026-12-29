# resources

Files shipped at runtime, or that the build is made from: licenses/, locks/ (`demucs-4.1.0-macos-arm64.txt`, compiled from `demucs-4.1.0.in`), presets/, ir/.

Implements: SPEC.md §2.6, §4.8.10. See the root SPEC.md.

## Regenerating the lock

```bash
MACOSX_DEPLOYMENT_TARGET=14.0 src-tauri/binaries/uv-aarch64-apple-darwin pip compile resources/locks/demucs-4.1.0.in \
  --python-version 3.12 --python-platform aarch64-apple-darwin --generate-hashes \
  --no-emit-package hf-xet -o resources/locks/demucs-4.1.0-macos-arm64.txt
```

`hf-xet` is left out: it only speeds up downloads, and the app downloads nothing. A lock change means
checking the stems again (a torch change can change them) and the license texts.

## Redirecting the app folder

`DUBWREN_APP_DIR` replaces `~/Library/Application Support/<bundle-id>` (custom presets live there).
