"""`prep.apply` (SPEC §4.8.2, §4.8.7): outputs, linked gain, prep.json and the preset-hash cache."""

import json
import math
import threading
import time
from pathlib import Path
from typing import Any

import numpy as np
import pyloudnorm
import pytest
import soundfile as sf
from prep_reference import SR, make_signal

from dubwren_engine import prep_apply
from dubwren_engine.errors import RpcError
from dubwren_engine.prep_apply import apply
from dubwren_engine.prep_derive import derive
from dubwren_engine.prep_run import ffmpeg_version

REPO = Path(__file__).resolve().parents[2]
CEILING = -0.3


@pytest.fixture(autouse=True)
def bundled_ffmpeg(monkeypatch: pytest.MonkeyPatch) -> str:
    found = sorted((REPO / "src-tauri/binaries").glob("ffmpeg-*"))
    assert found, "ffmpeg sidecar missing: run `just fetch-sidecars`"
    monkeypatch.setenv("DUBWREN_FFMPEG", str(found[0]))
    return str(found[0])


def db(x: float) -> float:
    return 20 * math.log10(x)


def read(path: Path | str) -> np.ndarray:
    data, sr = sf.read(path, dtype="float32", always_2d=True)
    assert sr == SR
    return data


def peak_db(x: np.ndarray) -> float:
    return db(float(np.max(np.abs(x))))


def rms_db(x: np.ndarray) -> float:
    return db(float(np.sqrt(np.mean(x.astype(np.float64) ** 2))))


def preset(link: bool = True, bass_gain: float = 6.0) -> dict[str, Any]:
    """bass (hot after +6 dB), vocals (pass-through) as mains, drums as the guide."""
    return {
        "schemaVersion": 1,
        "id": "link-test",
        "version": "1.0.0",
        "name": "Link test",
        "description": "Two mains and a guide.",
        "builtIn": False,
        "separation": {"model": "htdemucs", "needs": ["drums", "bass", "vocals"]},
        "outputs": [
            {"stem": "bass", "role": "main", "chain": [{"op": "gain", "db": bass_gain}]},
            {"stem": "vocals", "role": "main", "chain": []},
            {"stem": "drums", "role": "guide", "chain": []},
        ],
        "stemLink": {"enabled": link, "maxPeakDbfs": CEILING},
    }


@pytest.fixture
def stems_dir(tmp_path: Path) -> Path:
    d = tmp_path / "stems/htdemucs-1"
    d.mkdir(parents=True)
    levels = {"drums": 0.5, "bass": 0.9, "vocals": 0.3, "other": 0.2}
    for i, (name, level) in enumerate(levels.items()):
        x = make_signal(2.0, seed=20 + i)
        sf.write(d / f"{name}.wav", x / np.abs(x).max() * level, SR, subtype="FLOAT")
    return d


def run(stems_dir: Path, p: dict[str, Any] | None = None, **kw: Any) -> dict[str, Any]:
    return apply(p or preset(), kw.pop("params", {}), stems_dir, stems_dir / "prep", **kw)


def test_writes_the_outputs_and_prep_json_into_the_hash_named_folder(stems_dir: Path) -> None:
    result = run(stems_dir)
    folder = stems_dir / "prep" / f"link-test@1.0.0-{result['presetHash'][:8]}"
    assert sorted(Path(f).name for f in result["files"]) == [
        "bass.wav", "drums.guide.wav", "vocals.wav",
    ]  # fmt: skip
    assert all(Path(f).parent == folder for f in result["files"])
    meta = json.loads((folder / "prep.json").read_text())
    assert meta["presetHash"] == result["presetHash"]
    assert meta["linkedGainDb"] == result["linkedGainDb"]
    assert meta["preset"]["id"] == "link-test" and meta["params"] == {}
    assert meta["compilerVersion"] and meta["ffmpegVersion"] == ffmpeg_version()
    assert meta["compiled"] == result["compiled"]
    assert (
        result["compiled"]["bass"].startswith("volume=6dB") and result["compiled"]["vocals"] == ""
    )
    assert set(meta["timings"]) >= {"totalSec", "outputsSec"}
    assert not [p for p in (stems_dir / "prep").iterdir() if p.name.startswith(".tmp")]


def loudness(path: Path) -> float:
    return pyloudnorm.Meter(SR).integrated_loudness(read(path))


def entries(folder: Path) -> dict[str, dict[str, Any]]:
    return {e["file"]: e for e in json.loads((folder / "prep.json").read_text())["files"]}


def test_prep_json_holds_the_loudness_of_every_prepped_file_and_its_raw_input(
    stems_dir: Path,
) -> None:
    folder = Path(run(stems_dir)["files"][0]).parent

    found = entries(folder)

    assert set(found) == {"bass.wav", "vocals.wav", "drums.guide.wav"}
    for name, raw in [("bass", "bass.wav"), ("vocals", "vocals.wav"), ("drums.guide", "drums.wav")]:
        entry = found[f"{name}.wav"]
        assert entry["raw"]["file"] == raw  # relative to the stems folder
        assert entry["lufsI"] == pytest.approx(loudness(folder / f"{name}.wav"), abs=0.01)
        assert entry["raw"]["lufsI"] == pytest.approx(loudness(stems_dir / raw), abs=0.01)


def test_the_loudness_of_silence_is_null(stems_dir: Path) -> None:
    sf.write(stems_dir / "vocals.wav", np.zeros((SR, 2)), SR, subtype="FLOAT")
    sf.write(stems_dir / "bass.wav", np.zeros((SR, 2)), SR, subtype="FLOAT")
    sf.write(stems_dir / "drums.wav", np.zeros((SR, 2)), SR, subtype="FLOAT")

    found = entries(Path(run(stems_dir)["files"][0]).parent)

    assert [(e["lufsI"], e["raw"]["lufsI"]) for e in found.values()] == [(None, None)] * 3


def test_a_prep_folder_from_before_loudness_is_reused_and_filled_in(stems_dir: Path) -> None:
    first = run(stems_dir)
    folder = Path(first["files"][0]).parent
    meta = json.loads((folder / "prep.json").read_text())
    measured = meta["files"]
    meta.update(schemaVersion=1, files=[e["file"] for e in measured])
    (folder / "prep.json").write_text(json.dumps(meta))

    again = run(stems_dir)

    assert again["cached"] and again["files"] == first["files"]
    assert json.loads((folder / "prep.json").read_text())["files"] == measured


def test_raw_stems_are_never_written(stems_dir: Path) -> None:
    before = {p.name: p.read_bytes() for p in stems_dir.glob("*")}
    run(stems_dir)
    assert {p.name: p.read_bytes() for p in stems_dir.glob("*") if p.is_file()} == before
    assert {p.name for p in stems_dir.iterdir()} == {*before, "prep"}


def test_every_output_has_exactly_the_length_of_its_input(stems_dir: Path) -> None:
    run(stems_dir)
    for f in (stems_dir / "prep").glob("*/*.wav"):
        raw = f.name.removesuffix(".guide.wav").removesuffix(".wav")
        assert sf.info(f).frames == sf.info(stems_dir / f"{raw}.wav").frames


def test_linked_gain_fits_the_loudest_main_under_the_ceiling(stems_dir: Path) -> None:
    result = run(stems_dir)
    expected = CEILING - (db(0.9) + 6.0)  # bass peaks at 0.9 and gets +6 dB
    assert result["linkedGainDb"] == pytest.approx(expected, abs=0.01)
    mains = [read(stems_dir_file(result, n)) for n in ("bass.wav", "vocals.wav")]
    assert max(peak_db(m) for m in mains) == pytest.approx(CEILING, abs=0.01)


def test_linked_gain_keeps_level_ratios_within_001_db_and_covers_the_guide(
    stems_dir: Path,
) -> None:
    linked = run(stems_dir, preset(link=True))
    plain = run(stems_dir, preset(link=False))
    assert plain["linkedGainDb"] == 0.0 and linked["linkedGainDb"] < -4

    def level(result: dict[str, Any], name: str) -> float:
        (f,) = [f for f in result["files"] if Path(f).name == name]
        return rms_db(read(f))

    names = ["bass.wav", "vocals.wav", "drums.guide.wav"]
    for a, b in [(0, 1), (0, 2), (1, 2)]:
        ratio_linked = level(linked, names[a]) - level(linked, names[b])
        ratio_plain = level(plain, names[a]) - level(plain, names[b])
        assert ratio_linked == pytest.approx(ratio_plain, abs=0.01)
    # the guide got the same gain as the mains
    assert level(linked, "drums.guide.wav") - level(plain, "drums.guide.wav") == pytest.approx(
        linked["linkedGainDb"], abs=0.01
    )


def test_no_gain_when_the_peak_is_already_under_the_ceiling(stems_dir: Path) -> None:
    result = run(stems_dir, preset(bass_gain=-6.0))
    assert result["linkedGainDb"] == 0.0
    # pass-through of a float32 file is bit-identical
    assert np.array_equal(
        read(stems_dir / "vocals.wav"), read(stems_dir_file(result, "vocals.wav"))
    )


def stems_dir_file(result: dict[str, Any], name: str) -> str:
    (f,) = [f for f in result["files"] if Path(f).name == name]
    return f


def test_the_derived_stem_is_the_input_of_a_derived_output(stems_dir: Path, tmp_path: Path) -> None:
    source = tmp_path / "source.44k1.wav"
    sf.write(source, make_signal(2.0, seed=99) * 0.5, SR, subtype="FLOAT")
    p = preset(link=False)
    p["derive"] = [{"name": "no_drums", "method": "minus"}]
    p["outputs"] = [{"stem": "no_drums", "role": "main", "chain": []}]
    with pytest.raises(RpcError) as err:  # derive has not run yet
        run(stems_dir, p)
    assert err.value.error_code == "E_PREP_NO_DERIVED"
    (derived,) = derive(stems_dir, source, p["derive"])
    out = run(stems_dir, p)
    assert np.array_equal(read(derived), read(out["files"][0]))


def test_a_complete_cache_folder_is_skipped(
    stems_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    first = run(stems_dir)

    def boom(*_a: Any, **_k: Any) -> None:
        raise AssertionError("ffmpeg ran for a cached output")

    monkeypatch.setattr(prep_apply, "run_chain", boom)
    again = run(stems_dir)
    assert again["files"] == first["files"] and again["presetHash"] == first["presetHash"]
    assert again["linkedGainDb"] == first["linkedGainDb"] and again["cached"] is True
    assert first["cached"] is False


def test_changing_the_ffmpeg_or_compiler_version_invalidates_the_cache(stems_dir: Path) -> None:
    a = run(stems_dir)
    b = run(stems_dir, ffmpeg_version="9.9.9")
    c = run(stems_dir, compiler_version="999")
    assert len({a["presetHash"], b["presetHash"], c["presetHash"]}) == 3
    assert b["cached"] is False and c["cached"] is False
    assert len(list((stems_dir / "prep").iterdir())) == 3


def test_a_knob_change_makes_a_new_folder_and_never_touches_the_old_one(stems_dir: Path) -> None:
    p = preset()
    p["params"] = {
        "boost": {
            "label": "Boost",
            "targets": [{"pointer": "/outputs/0/chain/0/db"}],
            "kind": "number", "min": -6, "max": 6, "step": 1, "unit": "dB", "default": 6,
        }
    }  # fmt: skip
    a = run(stems_dir, p)
    b = run(stems_dir, p, params={"boost": 3})
    assert a["presetHash"] != b["presetHash"] and b["cached"] is False
    assert json.loads((Path(b["files"][0]).parent / "prep.json").read_text())["params"] == {
        "boost": 3
    }
    assert Path(a["files"][0]).is_file()


def test_two_outputs_are_processed_in_parallel(
    stems_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    real, lock = prep_apply.run_chain, threading.Lock()
    state = {"now": 0, "max": 0}

    def slow(*args: Any, **kwargs: Any) -> Path:
        with lock:
            state["now"] += 1
            state["max"] = max(state["max"], state["now"])
        time.sleep(0.3)
        try:
            return real(*args, **kwargs)
        finally:
            with lock:
                state["now"] -= 1

    monkeypatch.setattr(prep_apply, "run_chain", slow)
    run(stems_dir, preset(link=False))
    assert state["max"] == 2


def test_a_failed_run_leaves_no_folder_and_no_temp(stems_dir: Path) -> None:
    (stems_dir / "vocals.wav").unlink()
    with pytest.raises(RpcError) as err:
        run(stems_dir)
    assert err.value.error_code == "E_PREP_NO_STEMS"
    assert not (stems_dir / "prep").exists() or not list((stems_dir / "prep").iterdir())


def test_an_invalid_resolved_preset_is_rejected_with_its_path(stems_dir: Path) -> None:
    p = preset()
    p["outputs"][0]["chain"] = [{"op": "gain", "db": 50}]
    with pytest.raises(RpcError) as err:
        run(stems_dir, p)
    assert err.value.error_code == "E_PREP_BAD_PRESET" and "/outputs/0/chain/0/db" in str(err.value)


def test_apply_reports_monotonic_progress_from_zero_to_one(stems_dir: Path) -> None:
    seen: list[float] = []
    run(stems_dir, on_progress=seen.append)
    assert seen and seen[-1] == 1.0
    assert all(0.0 <= p <= 1.0 for p in seen)
    assert seen == sorted(seen)
    assert len(set(seen)) > 3, "more than start and end"


def test_a_cached_apply_reports_done_at_once(stems_dir: Path) -> None:
    run(stems_dir)
    seen: list[float] = []
    run(stems_dir, on_progress=seen.append)
    assert seen == [1.0]
