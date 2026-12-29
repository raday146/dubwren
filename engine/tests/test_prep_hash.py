"""presetHash = sha256(JCS(resolvedPreset) + compilerVersion + ffmpegVersion) (SPEC §4.8.4)."""

from prep_fixtures import valid_preset

from dubwren_engine.prep_preset import preset_hash

# Expected values come from `printf '%s' '<JCS text><compiler><ffmpeg>' | shasum -a 256`.
DOC = {"b": [True, None, "é"], "a": 2.0}


def test_hash_is_sha256_of_canonical_json_plus_compiler_and_ffmpeg_versions() -> None:
    assert (
        preset_hash(DOC, "c1.2.0", "ffmpeg-8.0.1")
        == "60c57cd81dbd6e2e4f4d5d1f7938614175af708bd991257499a3c21afeb808ce"
    )


def test_ffmpeg_version_changes_the_hash() -> None:
    assert (
        preset_hash(DOC, "c1.2.0", "ffmpeg-8.0.2")
        == "e9d10721f12fa05172af234eb43307c9b4712d992363e4ac53471a7639ba64fb"
    )


def test_compiler_version_changes_the_hash() -> None:
    assert preset_hash(DOC, "c1.3.0", "ffmpeg-8.0.1") != preset_hash(DOC, "c1.2.0", "ffmpeg-8.0.1")


def test_key_order_and_number_spelling_do_not_change_the_hash() -> None:
    reordered = {"a": 2, "b": [True, None, "é"]}

    assert preset_hash(reordered, "c", "f") == preset_hash(DOC, "c", "f")


def test_a_changed_value_changes_the_hash() -> None:
    preset = valid_preset()
    changed = valid_preset()
    changed["outputs"][0]["chain"][4]["db"] = -3.5

    assert preset_hash(changed, "c", "f") != preset_hash(preset, "c", "f")
