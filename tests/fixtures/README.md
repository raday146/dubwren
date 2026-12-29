# tests/fixtures

Fixture generators only. Audio is synthesized at test time and never committed.

- `make_fixtures.py <out_dir>`: small synthetic WAVs for the import tests (stereo 48 kHz and
  44.1 kHz, mono, 6-channel, silence, a file just over 30 minutes, a non-audio file). Run it with
  `uv run --project engine python tests/fixtures/make_fixtures.py <out_dir>`; the engine (pytest)
  and core (cargo) import tests call it themselves.

Implements: SPEC.md §7. See the root SPEC.md.
