"""`export.stems` (SPEC §4.8.9): clean WAVs from a prepped project plus a local manifest."""

import json
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import soundfile as sf
from wav_chunks import chunk_ids

from dubwren_engine.errors import RpcError
from dubwren_engine.export_stems import export_stems
from dubwren_engine.handlers import handle

SR = 44_100
FRAMES = SR  # one second
SHA = "ab" * 32
HASH = "3fa9c2e1" + "0" * 56
CLEAN = ["fmt ", "data"]


def noise(seed: int) -> np.ndarray:
    return (np.random.default_rng(seed).uniform(-0.5, 0.5, (FRAMES, 2))).astype("float32")


@pytest.fixture
def project(tmp_path: Path) -> Path:
    """A prepped project: raw stems (16-bit, as Demucs writes), a derived stem and the prep folder
    (float32 written by libsndfile, so with the `fact` and `PEAK` chunks ffmpeg/soundfile add)."""
    root = tmp_path / "nightdrive-1a2b3c"
    (root / "source").mkdir(parents=True)
    (root / "source/source.json").write_text(json.dumps({"sha256": SHA}))
    stems = root / "stems/htdemucs-9f8e7d6c"
    prep = stems / "prep/drum-replace-prep@1.0.0-3fa9c2e1"
    for folder in (stems / "derived", prep):
        folder.mkdir(parents=True)
    for i, name in enumerate(["drums", "bass", "vocals", "other"]):
        sf.write(stems / f"{name}.wav", noise(i), SR, subtype="PCM_16")
    sf.write(stems / "derived/no_drums.minus.wav", noise(7), SR, subtype="FLOAT")
    (stems / "separation.json").write_text(
        json.dumps(
            {
                "key": f"{SHA}|htdemucs|4.1.0|flags",
                "model": "htdemucs",
                "demucsVersion": "4.1.0",
                "stems": ["drums", "bass", "vocals", "other"],
            }
        )
    )
    for name, seed in [("no_drums.wav", 11), ("drums.guide.wav", 12)]:
        sf.write(prep / name, noise(seed), SR, subtype="FLOAT")
    (prep / "prep.json").write_text(
        json.dumps(
            {
                "schemaVersion": 1,
                "presetHash": HASH,
                "preset": {
                    "id": "drum-replace-prep",
                    "version": "1.0.0",
                    "outputs": [
                        {"stem": "no_drums", "role": "main", "chain": []},
                        {"stem": "drums", "role": "guide", "chain": []},
                    ],
                },
                "params": {"kickRoom": -3.0},
                "files": ["no_drums.wav", "drums.guide.wav"],
                "linkedGainDb": -0.8,
            }
        )
    )
    return root


def prep_dir(root: Path) -> Path:
    return root / "stems/htdemucs-9f8e7d6c/prep/drum-replace-prep@1.0.0-3fa9c2e1"


def run(root: Path, **overrides: Any) -> dict[str, Any]:
    settings = {
        "project": "NightDrive",
        "outputs": ["no_drums"],
        "includeRaw": False,
        "format": "pcm24",
        "sampleRate": "source",
        "template": "{project}_{stem}_{preset}.wav",
        "exportName": "take1",
        **overrides,
    }
    return export_stems(
        {"projectDir": str(root), "prepDir": str(prep_dir(root)), "settings": settings}
    )


def names(result: dict[str, Any]) -> list[str]:
    return sorted(Path(f).name for f in result["files"])


def test_the_prepped_inputs_do_carry_extra_chunks(project: Path) -> None:
    """The point of the clean writer: what goes in is not clean."""
    assert chunk_ids(prep_dir(project) / "no_drums.wav") != CLEAN


def test_default_template_names_the_file_project_stem_preset(project: Path) -> None:
    result = run(project)
    assert names(result) == ["NightDrive_no_drums_drum-replace-prep.wav"]
    assert Path(result["dir"]) == project / "renders/exports/stems/take1"


@pytest.mark.parametrize("fmt", ["pcm24", "float32"])
def test_every_exported_file_has_only_fmt_and_data_chunks(project: Path, fmt: str) -> None:
    result = run(project, format=fmt, outputs=["no_drums", "drums.guide"], includeRaw=True)
    assert len(result["files"]) == 2 + 4
    for file in result["files"]:
        assert chunk_ids(Path(file)) == CLEAN, file


def test_guide_and_raw_stems_are_named_and_selected(project: Path) -> None:
    both = run(project, outputs=["no_drums", "drums.guide"], includeRaw=True, exportName="a")
    assert names(both) == [
        "NightDrive_bass_raw.wav",
        "NightDrive_drums-guide_drum-replace-prep.wav",
        "NightDrive_drums_raw.wav",
        "NightDrive_no_drums_drum-replace-prep.wav",
        "NightDrive_other_raw.wav",
        "NightDrive_vocals_raw.wav",
    ]
    guide_only = run(project, outputs=["drums.guide"], exportName="b")
    assert names(guide_only) == ["NightDrive_drums-guide_drum-replace-prep.wav"]


def test_a_custom_template_is_used(project: Path) -> None:
    result = run(project, template="{preset}-{stem}-{project}.wav")
    assert names(result) == ["drum-replace-prep-no_drums-NightDrive.wav"]


def test_the_wav_extension_is_added_when_the_template_lacks_it(project: Path) -> None:
    assert names(run(project, template="{stem}")) == ["no_drums.wav"]


def test_float32_export_keeps_the_prepped_samples_exactly(project: Path) -> None:
    result = run(project, format="float32")
    src, _ = sf.read(prep_dir(project) / "no_drums.wav", dtype="float32")
    out, sr = sf.read(result["files"][0], dtype="float32")
    assert sr == SR and np.array_equal(out, src)


def test_pcm24_export_is_within_two_lsb_of_the_source(project: Path) -> None:
    result = run(project)
    src, _ = sf.read(prep_dir(project) / "no_drums.wav", dtype="float64")
    out, _ = sf.read(result["files"][0], dtype="float64")
    assert np.abs(out - src).max() * 2**23 <= 2.0  # rounding (½) + TPDF (±1) LSB


def test_48k_is_resampled_to_the_same_duration(project: Path) -> None:
    result = run(project, sampleRate=48000)
    info = sf.info(result["files"][0])
    assert (info.samplerate, info.frames, info.channels) == (48_000, 48_000, 2)


def test_source_and_44k1_both_keep_the_stem_rate(project: Path) -> None:
    for i, rate in enumerate(["source", 44100]):
        info = sf.info(run(project, sampleRate=rate, exportName=f"r{i}")["files"][0])
        assert (info.samplerate, info.frames) == (SR, FRAMES)


def test_the_manifest_records_what_the_files_came_from(project: Path) -> None:
    result = run(project, outputs=["no_drums"], includeRaw=True)
    manifest_path = Path(result["manifest"])
    assert manifest_path == Path(result["dir"]) / "stems.export-manifest.json"
    manifest = json.loads(manifest_path.read_text())
    assert manifest["schemaVersion"] == 1
    assert manifest["preset"]["id"] == "drum-replace-prep"
    assert manifest["preset"]["snapshot"]["outputs"][0]["stem"] == "no_drums"
    assert manifest["preset"]["hash"] == HASH and manifest["preset"]["params"] == {"kickRoom": -3.0}
    assert manifest["linkedGainDb"] == -0.8
    assert manifest["sourceSha256"] == SHA
    assert manifest["demucs"] == {"version": "4.1.0", "model": "htdemucs"}
    assert manifest["format"] == "pcm24" and manifest["sampleRate"] == SR
    assert manifest["createdAt"]
    listed = {f["file"]: f for f in manifest["files"]}
    assert set(listed) == {Path(f).name for f in result["files"]}
    assert listed["NightDrive_no_drums_drum-replace-prep.wav"]["kind"] == "prepped"
    assert listed["NightDrive_drums_raw.wav"]["kind"] == "raw"


def test_the_manifest_is_never_embedded_in_the_audio(project: Path) -> None:
    result = run(project)
    audio = Path(result["files"][0]).read_bytes()
    for needle in (b"export-manifest", SHA.encode(), b"htdemucs", b"4.1.0", b"LIST"):
        assert needle not in audio


def test_a_pass_through_preset_does_not_export_its_raw_twin(project: Path) -> None:
    """Under the Raw Stems preset a prepped drums file and the raw one would share a name."""
    prep = prep_dir(project)
    meta = json.loads((prep / "prep.json").read_text())
    meta["preset"]["id"] = "raw"
    meta["preset"]["outputs"] = [{"stem": "drums", "role": "main", "chain": []}]
    meta["linkedGainDb"] = 0.0
    meta["files"] = ["drums.wav"]
    (prep / "prep.json").write_text(json.dumps(meta))
    sf.write(prep / "drums.wav", noise(5), SR, subtype="FLOAT")
    result = run(project, outputs=["drums"], includeRaw=True)
    assert names(result) == [
        "NightDrive_bass_raw.wav",
        "NightDrive_drums_raw.wav",
        "NightDrive_other_raw.wav",
        "NightDrive_vocals_raw.wav",
    ]
    prepped = [f for f in result["files"] if f.endswith("drums_raw.wav")][0]
    src, _ = sf.read(prep / "drums.wav", dtype="float64")
    out, _ = sf.read(prepped, dtype="float64")
    assert np.abs(out - src).max() * 2**23 <= 2.0  # the prepped one wins


def test_a_second_export_under_the_same_name_gets_a_new_folder(project: Path) -> None:
    first, second = run(project), run(project)
    assert first["dir"] != second["dir"] and Path(first["files"][0]).is_file()
    assert Path(second["dir"]).name == "take1-2"


def test_the_default_folder_name_is_the_preset_and_a_timestamp(project: Path) -> None:
    result = export_stems(
        {
            "projectDir": str(project),
            "prepDir": str(prep_dir(project)),
            "settings": {
                "project": "NightDrive",
                "outputs": ["no_drums"],
                "includeRaw": False,
                "format": "pcm24",
                "sampleRate": "source",
                "template": "{project}_{stem}_{preset}.wav",
            },
        }
    )
    assert Path(result["dir"]).name.startswith("drum-replace-prep-20")


@pytest.mark.parametrize(
    "overrides",
    [
        {"template": "{project}_{preset}.wav"},  # no {stem}: files would overwrite each other
        {"template": "{stem}_{take}.wav"},  # unknown token
        {"template": "../{stem}.wav"},
        {"template": "a/{stem}.wav"},
        {"template": ""},
        {"outputs": ["nope"]},
        {"outputs": [], "includeRaw": False},
        {"format": "pcm16"},
        {"sampleRate": 96000},
        {"exportName": "../escape"},
        {"exportName": ""},
    ],
)
def test_bad_settings_are_refused_and_write_nothing(
    project: Path, overrides: dict[str, Any]
) -> None:
    with pytest.raises(RpcError) as err:
        run(project, **overrides)
    assert err.value.error_code.startswith("E_EXPORT_")
    assert not (project / "renders").exists()


def test_a_project_name_with_slashes_cannot_leave_the_export_folder(project: Path) -> None:
    result = run(project, project="../../Evil/Name")
    assert Path(result["files"][0]).parent == Path(result["dir"])


def test_a_guide_and_its_main_of_one_stem_stay_apart(project: Path) -> None:
    """A guide and a main of one stem, with a template that has no room for the role."""
    meta_path = prep_dir(project) / "prep.json"
    meta = json.loads(meta_path.read_text())
    meta["preset"]["outputs"][1] = {"stem": "no_drums", "role": "guide", "chain": []}
    meta_path.write_text(json.dumps(meta))
    (prep_dir(project) / "no_drums.guide.wav").write_bytes(
        (prep_dir(project) / "drums.guide.wav").read_bytes()
    )
    # Guides get `-guide` in {stem}, so the default template keeps them apart ...
    assert len(run(project, outputs=["no_drums", "no_drums.guide"])["files"]) == 2
    # ... but a template without {stem} cannot be told apart from itself.
    with pytest.raises(RpcError) as err:
        run(project, outputs=["no_drums", "no_drums.guide"], template="{project}.wav")
    assert err.value.error_code == "E_EXPORT_BAD_TEMPLATE"


def test_choosing_an_output_twice_is_refused(project: Path) -> None:
    with pytest.raises(RpcError) as err:
        run(project, outputs=["no_drums", "no_drums"])
    assert err.value.error_code == "E_EXPORT_BAD_OUTPUTS"


def test_a_missing_prepped_file_fails_cleanly_with_no_partial_folder(project: Path) -> None:
    (prep_dir(project) / "no_drums.wav").unlink()
    with pytest.raises(RpcError) as err:
        run(project)
    assert err.value.error_code == "E_EXPORT_MISSING"
    assert not (project / "renders/exports/stems/take1").exists()


def test_a_prep_folder_outside_the_project_is_refused(project: Path, tmp_path: Path) -> None:
    with pytest.raises(RpcError) as err:
        export_stems(
            {
                "projectDir": str(project),
                "prepDir": str(tmp_path),
                "settings": {"project": "x", "outputs": ["a"], "format": "pcm24"},
            }
        )
    assert err.value.error_code == "E_EXPORT_BAD_PREP"


def test_the_rpc_method_is_registered_and_reports_progress(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dubwren_engine import notify

    seen: list[dict[str, Any]] = []
    monkeypatch.setattr(notify, "_sink", seen.append)
    response = handle(
        {
            "jsonrpc": "2.0",
            "id": 7,
            "method": "export.stems",
            "params": {
                "projectDir": str(project),
                "prepDir": str(prep_dir(project)),
                "settings": {
                    "project": "NightDrive",
                    "outputs": ["no_drums", "drums.guide"],
                    "format": "float32",
                    "exportName": "rpc",
                },
            },
        }
    )
    assert response is not None and "result" in response, response
    assert len(response["result"]["files"]) == 2
    fractions = [m["params"]["fraction"] for m in seen]
    assert fractions == sorted(fractions) and fractions[-1] == 1.0


def _make_pass_through(project: Path, preset_id: str) -> None:
    prep = prep_dir(project)
    meta = json.loads((prep / "prep.json").read_text())
    meta["preset"]["id"] = preset_id
    meta["preset"]["outputs"] = [{"stem": "drums", "role": "main", "chain": []}]
    meta["linkedGainDb"] = 0.0
    meta["files"] = ["drums.wav"]
    (prep / "prep.json").write_text(json.dumps(meta))
    sf.write(prep / "drums.wav", noise(5), SR, subtype="FLOAT")


def test_raw_6_pass_through_does_not_export_every_stem_twice(project: Path) -> None:
    """drums_raw-6.wav and drums_raw.wav would be the same audio: only the prepped one is kept."""
    _make_pass_through(project, "raw-6")
    result = run(project, outputs=["drums"], includeRaw=True)
    assert names(result) == [
        "NightDrive_bass_raw.wav",
        "NightDrive_drums_raw-6.wav",
        "NightDrive_other_raw.wav",
        "NightDrive_vocals_raw.wav",
    ]


def test_a_processed_stem_colliding_with_its_raw_name_is_refused(project: Path) -> None:
    """Different audio under one name must not silently drop one of them."""
    meta = json.loads((prep_dir(project) / "prep.json").read_text())
    meta["preset"]["outputs"] = [
        {"stem": "drums", "role": "main", "chain": [{"op": "gain", "db": -3}]}
    ]
    (prep_dir(project) / "prep.json").write_text(json.dumps(meta))
    sf.write(prep_dir(project) / "drums.wav", noise(5), SR, subtype="FLOAT")
    with pytest.raises(RpcError) as err:
        run(project, outputs=["drums"], includeRaw=True, template="{stem}.wav")
    assert err.value.error_code == "E_EXPORT_BAD_TEMPLATE"
