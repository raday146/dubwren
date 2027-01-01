# Replacing the splitter: the prepared plan

Dubwren splits songs with Demucs and ships its weights, for which no license was granted
([NOTICE](../resources/licenses/demucs-weights/NOTICE.md), SPEC §6 R6). This page is the plan for the
day they have to go. Nothing here is built. It lives on the branch `feat/alt-splitter` only.

Written against `main` at `5d68d29` (2027-01-01). Where it says "tried", the model ids in the Demucs
adapter were renamed in a throwaway copy and the tests were run; no other model was downloaded or run.
SPEC.md wins over this page.

**In a hurry? Go to [Removing the weights quickly](#5-removing-the-weights-quickly).**

## Three traps

1. **The adapter alone breaks songs.** After a split, the core writes the model id into `project.json`
   without checking it against the schema (`project::update`). The engine checks it when the song is
   opened, and refuses an id it does not know: "The project's project.json is damaged". So the schema
   change (section 3) must land before the adapter, or with it.
2. **Standard quality ignores the adapter.** For a new split, `prep_plan.py` takes the standard model
   from the Prep Preset (`htdemucs`), not from the adapter. Tried: "Unknown separation model
   htdemucs." High quality does use the adapter's model.
3. **Do not rename the model in the built-in presets.** A custom preset must have the same `separation`
   as its parent (ADR-0019), so every custom preset a user has saved would be refused. It would also
   change every preset hash, and with it the prepped-file cache. Fix trap 2 in the planner instead.

## 1. Files to touch

### The adapter and its engine

| File | Change |
|---|---|
| `src-tauri/src/splitter/<name>.rs` | New: the adapter (section 2) |
| `src-tauri/src/splitter/<name>.json` | New: pins for Python and every model file, with SHA-256 |
| `src-tauri/src/splitter/mod.rs` | `pub mod <name>;`, and `active()` returns the new adapter |
| `src-tauri/src/splitter/demucs.rs`, `demucs.json` | Delete, once nothing uses them |
| `resources/locks/<name>.in`, `<name>-macos-arm64.txt` | New: the packages, pinned with hashes |
| `resources/locks/demucs-4.1.0.in`, `demucs-4.1.0-macos-arm64.txt` | Delete. `gen-licenses.mjs` lists the packages of every `.txt` in this folder |
| `scripts/fetch-splitter.sh` | Names `demucs.json` as the default, `python3.12`, torch's folders, and downloads from Hugging Face into its cache layout. All of that is specific to Demucs |

`justfile` and `src-tauri/tauri.bundle.conf.json` need no change: they only name `target/splitter/`.

### The planner and the project format

| File | Change |
|---|---|
| `engine/src/dubwren_engine/prep_plan.py` | `run_model`: use `standard`, not the preset's model (trap 2). Decide on reuse of Demucs stems (section 3) |
| `contracts/src/project.ts` | The new ids in `separation.model`, and the next `schemaVersion` |
| `contracts/project.schema.json`, `engine/src/dubwren_engine/project_models.py` | Generated: run `just gen-contracts` |
| `engine/src/dubwren_engine/project_doc.py` | `SCHEMA_VERSION` and an empty migration step |
| `src-tauri/src/project.rs` | `SCHEMA_VERSION` |
| `ui/src/documentStore.ts` | `SCHEMA_VERSION` |

`project_doc.py` and `project.rs` also hold the rule "6 stems if and only if `htdemucs_6s`". It stays,
for old songs. A new model with six stems would need it changed.

### The interface

| File | Change |
|---|---|
| `ui/src/prep/AdvancedSettings.tsx` | Overlap and Shifts, with Demucs's defaults and limits. Hide what the new splitter does not have |
| `ui/src/prep/PrepPanel.tsx` | The Standard / High quality choice. Hide it if there is only one model |
| `ui/src/Split.tsx` | `nextLowerMemory` retries with `segment: 7`, then the CPU. Both are Demucs's |
| `ui/src/licenses/Licenses.tsx` | `Weights()` is a fixed text about the Demucs weights |

`ui/src/prep/planLine.ts` shows the model id as it is ("Will separate (4 stems, htdemucs)"). It needs
no change unless the new id reads badly.

### Licenses and documents

| File | Change |
|---|---|
| `resources/licenses/index.json` | Replace both "Demucs model weights" entries, and check the entries for what only the old lock brought in (`LAME (inside lameenc)`, for example) |
| `resources/licenses/<name>-weights/` | New: the license of the new weights, or a notice |
| `resources/licenses/demucs-weights/` | Delete |
| `README.md`, `LICENSE-SCOPE.md` | Both speak about the Demucs weights |
| `SPEC.md` | First of all: §0, §2.6, §2.8, §4.3, §4.5, §4.8.5, §6 R6, §7 to §9 |
| `docs/adr/` | A new ADR. It replaces 0016 and the weights part of 0021; do not rewrite those |
| `GLOSSARY.md`, `resources/README.md`, `scripts/README.md` | They name Demucs or its lock file |

### Tests

| File | Why |
|---|---|
| `src-tauri/src/separate/plan.rs`, `service.rs` | Tried: 4 and 1 unit tests fail on a new id |
| `src-tauri/tests/prep_job.rs` | Tried: 8 of 9 fail. With the planner fix, only the 2 that name the ids |
| `src-tauri/src/separate/errors.rs`, `run.rs`, `progress.rs` | They test Demucs's error texts, environment and progress lines through `active()` |
| `src-tauri/tests/separate_real.rs` | The real engine, including one progress bar per shift |
| `src-tauri/tests/sidecars.rs` | Requires a license entry for `htdemucs` and for `htdemucs_ft` |
| `scripts/tests/run.sh` | Names the Demucs lock. If that file is gone, the checksum test still passes, but for the wrong reason |
| `scripts/tests/gen-licenses.test.mjs` | Uses the lock's name in its fixture |
| `ui/src/licenses/Licenses.test.tsx` | Checks the text about the weights |
| `ui/src/Split.test.tsx`, `SplitGuided.test.tsx`, `prep/PrepPanel.test.tsx` | The advanced controls, quality and low-memory retry |
| Fixtures that say `schemaVersion: 7` | Find them with the command below. `src-tauri/src/prep/state.rs` uses version 8 as "a newer app" |

In `service.rs`, `a_damaged_engine_says_so_and_demucs_never_starts` asks for the weights of `htdemucs`.
With a new adapter that list is empty and the test passes without testing anything: change the id.

Most other tests that say `htdemucs` only use it as a folder name or as an old song. Leave them: they
prove that old songs still work.

To list everything again after `main` has moved:

```bash
git grep -lniE 'demucs|splitter' -- ':!docs/alt-splitter.md'
git grep -nE 'schemaVersion"?: ?[0-9]+|SCHEMA_VERSION' -- ':!spikes'
```

## 2. What the adapter must provide

It implements the trait `Splitter` in `src-tauri/src/splitter/mod.rs`:

| Method | Must give |
|---|---|
| `name`, `version` | The version goes into the stems key, so a new version splits again |
| `interpreter` | The program to run, relative to the engine folder |
| `weights(model)` | Every model file with its SHA-256. **An empty list means "damaged"**: the split never starts |
| `qualities` | The standard model, then the high one. The same id twice if there is only one |
| `stem_count(model)` | Also for models no longer offered: 6 for `htdemucs_6s`, 4 for `htdemucs` and `htdemucs_ft`. Library cards and old songs depend on it |
| `plan` | The checked request: stems, number of progress bars, and `flags` |
| `split_args` | The argument list. It never goes through a shell |
| `env_vars`, `split_env_vars` | Where the models are, and **whatever stops the splitter from downloading** |
| `progress(line)` | The percentage in a line, or `None` |
| `output_dir` | The folder with the finished `<stem>.wav` files |
| `classify` | The words for a failure: `E_SEP_OOM`, `E_SEP_DECODE` or `E_SEP_FAILED` |

What the rest of the code expects of it:

- **Stems:** `drums`, `bass`, `vocals` and `other`, under exactly these names. The presets and the
  planner (`STEMS_4`) know no others.
- **Length:** each stem has the source's length, give or take one sample. The source is float32, stereo,
  44.1 kHz.
- **Level:** no stem is rescaled. The stems must add up to the source within ±0.5 dB RMS (SPEC §4.3).
  Ask for float32 output. The app checks the length, not the format.
- **Progress on stderr.** Progress on stdout is not read. A falling percentage counts as the next bar.
- **`flags`** spells out every setting that changes the sound. The planner reads `overlap=` and
  `shifts=` from it. Without both, a user who has set either control gets a new split every time.
- **The same input gives the same output.** The cache relies on it.
- **No writing into the app and no network.** The app is signed, and works offline.
- **The low-memory retry** sends `segment: 7` and `device: "cpu"`. Refusing them ends the retry with an
  error, so accept them or change `Split.tsx`.

If upstream's command line does not fit, a small script of our own has to sit between. Where it lives
and how it gets into the engine folder is still to be decided.

## 3. What changes in the project format

| Stored | Today | With a new splitter |
|---|---|---|
| `project.json`, `separation.model` | `htdemucs`, `htdemucs_6s` or `htdemucs_ft` | **Add** the new ids. Never remove the old ones: songs made with Demucs must still open |
| `project.json`, `schemaVersion` | 7 | 8. Nothing to convert: the step is empty, like 5 to 6 and 6 to 7 |
| Prep Preset, `separation.model` | always `htdemucs` | Unchanged (trap 3). Say in SPEC that it is a fixed word and not a choice |
| `separation.json`, `demucsVersion` | Demucs's version | Keep the name and store the new splitter's version. Old records are read by this name |
| Export records, `demucs: { model, version }` | Demucs | Keep for now. Renaming it is a separate decision |
| `stems/<model>-<hash>/` | `htdemucs-…` | The new id. Old folders stay where they are |

An older app refuses a version 8 song with "saved by a newer version". Without the new version number
it would call the song damaged. One case remains: the core does not raise the version of an old file when
it stores a split, so a version 7 file can hold a new id until it is next saved from the interface.

**To decide: stems already made with Demucs.** The songs open, mix and export either way. But the planner
reuses only stems of the adapter's two models. Tried: with new ids, a Demucs song is split again as soon as
a plan needs its stems, for example after changing a preset.

- Leave it: simple, but the song's stems will sound different, and the user must be told beforehand.
- Accept `htdemucs` and `htdemucs_ft` in `prep_plan.py` as well: nothing changes until the user asks for a
  new split. **Recommended**, unless the reason for the removal also covers the stems.

## 4. How to test it

1. `just gen-contracts`, then `just lint`, `just test` and `just check-release`.
2. `just fetch-splitter` twice. The second run must do nothing. Change one digit of a checksum: it must fail.
3. The real engine, by hand; CI does not run it:
   `cargo test -p dubwren --test separate_real -- --include-ignored --nocapture`.
   It **skips without failing** when `target/splitter/files.json` is missing, so read the output.
4. Level: sum the four stems and compare with the source (±0.5 dB RMS). Split the same song twice and
   compare the files.
5. On copies of real songs: one with Demucs stems, one with six stems, one with a custom preset. Open, mix,
   change the preset, export. Then split a new song, **quit, and open it again** (trap 1).
6. During a split: cancel; fill the memory; use a song longer than ten minutes.
7. `just bundle`, then split with the network off, on a Mac account without Python, `uv` or Homebrew
   (SPEC §6 R3).
8. Settings ▸ Licenses: the new weights are there, and nothing about Demucs is left.
9. Listen. Compare drums and bass with the Demucs stems of a few songs. No test replaces this.

## 5. Removing the weights quickly

This is a technical checklist, not legal advice.

**First: stop handing them out. No code needed.**

1. Save the request: who asks, for which files, by when.
2. Look for published builds: `gh release list -R raday146/dubwren`. On 2027-01-01 there were none. Hide any
   that contain the weights with `gh release edit <tag> --draft`, and take down copies elsewhere.
3. Run no `just bundle` and publish nothing until the steps below are done.
4. Say in `README.md` that downloads are paused.

What does **not** need cleaning:

- Git: the weights were never committed. No history rewrite and no force push.
- CI: no job downloads them (only the script's own test runs there, with a fake file), so its caches do not
  hold them.
- Installed copies: the app has no way to change them from outside. Tell people in the README and in the
  next release.

**Then choose.**

*A. A replacement is cleared for use (section 6) and built:* go on with "The replacement" below.

*B. There is none yet:* ship a version that cannot split. Songs that are already split still open, mix and
export. Not built or tried; from the code it takes:

1. `"models": {}` in `demucs.json`. The build then fetches no weights, and every split stops before it starts.
2. New words for that stop. Today it says the engine is damaged and to download Dubwren again, which would be
   wrong (`damaged()` in `src-tauri/src/separate/service.rs`). Better: no Split button, and a sentence why.
3. The license entries, notice, README and Licenses page from section 1, with the tests that require them.
   `separate_real.rs` has nothing left to test.
4. Open the built app and search it: no `.safetensors` file may be in `Contents/Resources/splitter/`.

**The replacement, in this order.** Work on a branch made from this one.

1. Settle license and training data in writing (section 6). Stop here if that fails.
2. SPEC.md and the ADR.
3. The project format: contracts, `project_doc.py`, `project.rs`, `documentStore.ts`.
4. The planner: `standard` instead of the preset's model, and the decision about old stems.
5. Pins, lock and `fetch-splitter.sh`.
6. The adapter, then `active()`. Only now does the app use it.
7. The interface: quality, advanced controls, low-memory retry.
8. Delete Demucs: adapter, pins, lock, notice, license entries, texts.
9. All of section 4.
10. On every Mac that builds Dubwren, the old weights are still in `target/splitter-cache/`, and also in
    `target/splitter/` until the next build. Delete both folders; the next build makes them again.
11. Publish. Say in the notes that new splits will sound different.

## 6. Candidates

Neither is chosen, and neither was downloaded or run. The sources were read on 2027-01-01; read them again
before deciding. **What was said** is quoted from the original. **Still to check** is open.

Find out first *why* the Demucs weights have to go. If the reason is the MUSDB18 training data, SCNet has
the same problem.

### SCNet ([starrytong/SCNet](https://github.com/starrytong/SCNet), read at `5d95bf9`)

**What was said**

- Code: MIT ([LICENSE](https://github.com/starrytong/SCNet/blob/main/LICENSE)).
- Weights: the repository's owner wrote on 2026-07-17 that "the released SCNet and SCNet-large pretrained
  weights are distributed under the MIT License", and that redistributing them, with attribution, is welcome
  ([issue 35](https://github.com/starrytong/SCNet/issues/35#issuecomment-4999873539)). The question came from
  an MIT-licensed tool. The README itself says nothing about a license for the weights.
- Training data: "The model checkpoint was trained on the MUSDB dataset" (README). The
  [paper](https://arxiv.org/abs/2401.13276) names MUSDB18-HQ, and MoisesDB as additional data in some
  experiments.
- MUSDB18-HQ "is provided for educational purposes only and the material contained in them should not be used
  for any commercial purpose without the express permission of the copyright holders"
  ([Zenodo](https://zenodo.org/records/3338373)).
- MoisesDB's README gives its license as `cc-by-nc-sa-4.0`
  ([moises-db](https://github.com/moises-ai/moises-db)). The owner used some of its songs for validation
  ([issue 29](https://github.com/starrytong/SCNet/issues/29#issuecomment-2667952132)).

**Still to check: license and training data**

- Whether the MUSDB18-HQ terms reach weights trained on it, and whether the authors could then grant MIT. That
  needs someone who knows the law.
- What SCNet-large was trained on. The README does not say.
- Later questions about paid apps and the dataset, in issues 35 and 36, had no answer from the owner.

**Still to check: technical**

- The README links the weights on Google Drive, with no revision and no checksum. The build needs a fixed
  address and SHA-256.
- The sources are `drums`, `bass`, `other` and `vocals`, which fits. `scnet/inference.py` uses CUDA or the CPU,
  not Apple's GPU; takes a folder, not a file; turns progress off; and sets no sample format when writing. So
  it needs a script of our own.
- Whether its requirements (`torch==2.8.0` and others) can be locked for Python 3.12 on macOS 14, and their
  licenses. The README describes no installable package.
- Speed on a Mac, memory, and sound.

### Spleeter ([deezer/spleeter](https://github.com/deezer/spleeter), read at `6f2c8a2`)

**What was said**

- Code: "The code of **Spleeter** is MIT-licensed" (README). It does not mention the weights.
- Weights: the authors' [paper](https://github.com/deezer/spleeter/blob/master/paper.md) says "source code and
  pre-trained models are available on github and distributed under a MIT license".
- Training data: "The models were trained on Deezer's internal datasets", "not trained, validated or optimized
  in any way with musdb18 data", and "we cannot release the training data for copyright reasons" (same paper).

**Still to check: license and training data**

- Whether MIT covers the weights. Issues [898](https://github.com/deezer/spleeter/issues/898),
  [957](https://github.com/deezer/spleeter/issues/957) and
  [959](https://github.com/deezer/spleeter/issues/959) ask exactly this. None had an answer from Deezer.
- What rights Deezer had in the songs it trained on, and whether any limit passes to the weights.
- The README asks that automated agents do not contact the maintainers about this. A person should read those
  issues first, and write only if something is still open.

**Still to check: technical**

- `pyproject.toml` asks for Python below 3.12 and `tensorflow` 2.12.1. Dubwren's engine is Python 3.12.
  The README warns of "known issues with Apple M1 chips".
- The released models "discard frequencies above 11kHz in the separated files"
  ([FAQ](https://github.com/deezer/spleeter/wiki/5.-FAQ)). A 16 kHz variant "may result in unexpected
  artefacts". Against Demucs that may already rule it out.
- It handles at most 600 seconds unless told otherwise (`--duration`), and downloads a model whose folder is
  missing. The adapter must prevent both.
- There is one 4-stem model, so no High quality. Its stem names fit: `vocals`, `drums`, `bass`, `other`.
- The weights are archives on the release `v1.4.0`, with a `checksum.json`. `fetch-splitter.sh` does not unpack
  model files yet.
- The sample format it writes, its progress output, speed on a Mac, and sound.

## 7. Keeping this branch up to date

Merge `main` into the branch, now and then and before using the plan. Never rebase and never force push.

```bash
git fetch origin
git switch feat/alt-splitter
git pull --ff-only origin feat/alt-splitter
git merge --no-edit origin/main
git push origin feat/alt-splitter
```

- The merge commit carries this clone's Git name and email, and the repository is public. Check
  `git config user.email` first.
- The branch adds one file that `main` does not have, so a conflict is unlikely. If there is one,
  `git merge --abort` returns to where you were.
- "Already up to date" means there was nothing to do.
- A clean merge does not mean this page is still right. Run the two searches in section 1, compare them with
  the tables, and change the commit named at the top.
- Nothing goes the other way: this branch is not merged into `main`, and nothing is pushed to `main` from it.
