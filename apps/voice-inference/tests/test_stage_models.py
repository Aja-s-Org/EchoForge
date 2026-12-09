"""Model staging tests with fake Hugging Face downloads and a fake bucket."""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from voice_inference.config import Settings
from voice_inference.stage_models import DEFAULT_MODELS_FILE, build, build_urls, plan, plan_urls, upload

CONFIG = {
    "models": [
        {
            "repository": "SWivid/F5-TTS",
            "revision": "a" * 40,
            "files": {"F5TTS_v1_Base/model_1250000.safetensors": "f5-tts/model.safetensors"},
        },
        {
            "repository": "openai/whisper-large-v3-turbo",
            "revision": "b" * 40,
            "huggingface_cache": True,
            "files": {"config.json": None, "model.safetensors": None},
        },
    ]
}


def fake_download(tmp_path: Path):
    """Mimic hf_hub_download: a blob file plus a symlink in snapshots/."""
    calls = []

    def download(repo_id: str, filename: str, revision: str, cache_dir: str) -> str:
        calls.append((repo_id, filename, revision))
        blob = Path(cache_dir) / "blobs" / f"{repo_id.replace('/', '-')}-{filename.replace('/', '-')}"
        blob.parent.mkdir(parents=True, exist_ok=True)
        blob.write_text(f"{repo_id}:{filename}")
        link = Path(cache_dir) / "snapshots" / revision / filename
        link.parent.mkdir(parents=True, exist_ok=True)
        if not link.exists():
            os.symlink(blob, link)
        return str(link)

    return download, calls


def test_plan_lays_out_cached_models_as_a_hugging_face_snapshot():
    files, extras = plan(CONFIG)

    targets = [f.target for f in files]
    assert targets == [
        "f5-tts/model.safetensors",
        f"huggingface/hub/models--openai--whisper-large-v3-turbo/snapshots/{'b' * 40}/config.json",
        f"huggingface/hub/models--openai--whisper-large-v3-turbo/snapshots/{'b' * 40}/model.safetensors",
    ]
    assert extras == {"huggingface/hub/models--openai--whisper-large-v3-turbo/refs/main": "b" * 40}


def test_plan_requires_a_target_for_plain_files():
    config = {"models": [{"repository": "x/y", "revision": "c" * 40, "files": {"a.bin": None}}]}
    with pytest.raises(ValueError, match="No target path"):
        plan(config)


def test_build_downloads_pinned_revisions_and_copies_real_files(tmp_path):
    download, calls = fake_download(tmp_path)
    out_dir = tmp_path / "out"

    written = build(CONFIG, out_dir, cache_dir=tmp_path / "cache", download=download)

    assert ("SWivid/F5-TTS", "F5TTS_v1_Base/model_1250000.safetensors", "a" * 40) in calls
    checkpoint = out_dir / "f5-tts" / "model.safetensors"
    assert checkpoint.read_text() == "SWivid/F5-TTS:F5TTS_v1_Base/model_1250000.safetensors"
    assert not checkpoint.is_symlink()
    snapshot = out_dir / f"huggingface/hub/models--openai--whisper-large-v3-turbo/snapshots/{'b' * 40}"
    assert (snapshot / "model.safetensors").read_text() == "openai/whisper-large-v3-turbo:model.safetensors"
    refs = out_dir / "huggingface/hub/models--openai--whisper-large-v3-turbo/refs/main"
    assert refs.read_text() == "b" * 40
    assert len(written) == 4


def test_layout_matches_what_the_service_loads(tmp_path):
    """The staged Chatterbox files must be where the engine loads them from."""
    from voice_inference.engine import MODEL_FILES

    config = json.loads(DEFAULT_MODELS_FILE.read_text())
    files, extras = plan(config)
    targets = {f.target for f in files}
    settings = Settings.from_env({"MODEL_DIR": "/models"})
    model_dir = settings.chatterbox_dir.relative_to("/models").as_posix()
    for name in MODEL_FILES:
        assert f"{model_dir}/{name}" in targets
    # Cangjie5_TC.json is looked up with hf_hub_download(cache_dir=<model dir>).
    [revision] = {model["revision"] for model in config["models"] if "repository" in model}
    cache = f"{model_dir}/models--ResembleAI--chatterbox"
    assert f"{cache}/snapshots/{revision}/Cangjie5_TC.json" in targets
    assert extras == {f"{cache}/refs/main": revision}


def test_only_permissively_licensed_weights_are_staged():
    """Only permissively licensed, pinned weights are staged."""
    config = json.loads(DEFAULT_MODELS_FILE.read_text())
    assert config["bucketPrefix"] == "models/v2"
    for model in config["models"]:
        if "repository" in model:
            assert model["repository"] == "ResembleAI/chatterbox"
            assert model["license"] == "mit"
        elif "/KimberleyJSN/melbandroformer/" in model["url"]:
            assert model["license"] == "mit"
        elif "/alibabasglab/MossFormer2_SE_48K/" in model["url"]:
            assert model["license"] == "apache-2.0"
            assert "/eff8c97925c8bec812af707814b3e5d777fd4503/" in model["url"]
            assert model["target"] == "mossformer2_se/last_best_checkpoint.pt"
            assert model["sha256"] == "03692b9f773bbd6bb43b9c5a41f96b1e28affd66e13796b7bec66ad3d8b227c6"
        elif "/ResembleAI/resemble-enhance/" in model["url"]:
            assert model["license"] == "mit"
            assert "/4e3510ce4a8391159f665903544c5150bee7b2cb/" in model["url"]
        elif "/resemble-ai/resemble-enhance/" in model["url"]:
            assert model["license"] == "mit"
            assert "/8e978149bfe8abab3eb77d965d579a111afdb0ff/" in model["url"]
        elif "/Rikorose/DeepFilterNet/" in model["url"]:
            assert model["license"] == "mit OR apache-2.0"
        else:
            raise AssertionError(f"unexpected model source: {model}")


def test_deepfilternet_is_pinned_to_a_commit_with_its_licences():
    downloads = [
        item
        for item in plan_urls(json.loads(DEFAULT_MODELS_FILE.read_text()))
        if "/Rikorose/DeepFilterNet/" in item.url
    ]
    commit = "7b14b895fe7fc42cab72b4a4c1e49c982bd6404b"
    deepfilter = [item for item in downloads if "/Rikorose/DeepFilterNet/" in item.url]
    assert deepfilter
    assert all(f"/{commit}/" in item.url for item in deepfilter)
    targets = {t for item in deepfilter for t in (item.files.values() if item.files else [item.target])}
    assert targets == {
        "deepfilternet/DeepFilterNet3/config.ini",
        "deepfilternet/DeepFilterNet3/checkpoints/model_120.ckpt.best",
        "deepfilternet/LICENSE-MIT",
        "deepfilternet/LICENSE-APACHE",
    }


def test_melband_roformer_is_pinned_to_the_mit_revision():
    # #169: the model card says MIT only from ac9b061; earlier revisions say
    # unknown or gpl-3.0, so the pin must not move to main or an older one.
    downloads = [
        item
        for item in plan_urls(json.loads(DEFAULT_MODELS_FILE.read_text()))
        if "/KimberleyJSN/melbandroformer/" in item.url
    ]
    revision = "ac9b0614ab3cd7f77219e18ba494dfd93956c348"
    assert all(item.url.startswith(f"https://huggingface.co/KimberleyJSN/melbandroformer/resolve/{revision}/") for item in downloads)
    assert {item.target: item.sha256 for item in downloads} == {
        "melbandroformer/MelBandRoformer.ckpt": "87201f4d31afb5bc79993230fc49446918425574db48c01c405e44f365c7559e",
        "melbandroformer/README.md": "5c1b3fd193f37b9dcdd947a12e566189f1c9d2664f4e5e95548e6a4b9fc7adab",
    }


def test_melband_roformer_layout_matches_what_the_separator_loads():
    from voice_inference.enhance import ENHANCE_MODEL_SUBDIRS, MELBAND_ROFORMER_DIR, MELBAND_ROFORMER_FILES

    downloads = plan_urls(json.loads(DEFAULT_MODELS_FILE.read_text()))
    targets = {item.target for item in downloads}
    for relative in MELBAND_ROFORMER_FILES:
        assert (MELBAND_ROFORMER_DIR / relative).as_posix() in targets
    # Its own directory, so denoise jobs (which copy deepfilternet/) never copy it.
    assert ENHANCE_MODEL_SUBDIRS["remove_music"] == "melbandroformer"
    assert ENHANCE_MODEL_SUBDIRS["denoise"] == "deepfilternet"


def test_mossformer2_layout_matches_what_the_denoiser_loads():
    from voice_inference.enhance import ENHANCE_MODEL_SUBDIRS, MOSSFORMER2_DIR, MOSSFORMER2_FILES

    downloads = plan_urls(json.loads(DEFAULT_MODELS_FILE.read_text()))
    targets = {item.target for item in downloads}
    for relative in MOSSFORMER2_FILES:
        assert (MOSSFORMER2_DIR / relative).as_posix() in targets
    assert ENHANCE_MODEL_SUBDIRS["strong_denoise"] == "mossformer2_se"
    assert ENHANCE_MODEL_SUBDIRS["denoise"] == "deepfilternet"
    assert ENHANCE_MODEL_SUBDIRS["remove_music"] == "melbandroformer"


def test_resemble_enhance_is_pinned_and_staged_separately():
    downloads = [
        item
        for item in plan_urls(json.loads(DEFAULT_MODELS_FILE.read_text()))
        if "/ResembleAI/resemble-enhance/" in item.url or item.target == "resemble_enhance/LICENSE"
    ]
    revision = "4e3510ce4a8391159f665903544c5150bee7b2cb"
    assert downloads
    assert all(f"/{revision}/" in item.url for item in downloads if "/ResembleAI/" in item.url)
    assert {item.target: item.sha256 for item in downloads} == {
        "resemble_enhance/enhancer_stage2/ds/G/default/mp_rank_00_model_states.pt":
            "f9d035f318de3e6d919bc70cf7ad7d32b4fe92ec5cbe0b30029a27f5db07d9d6",
        "resemble_enhance/hparams.yaml":
            "80c3f15bc5a5b2cacf2c698699a0f6599d62911c0d53e1d6dee895c0d7cbaeac",
        "resemble_enhance/ds/G/latest":
            "37a8eec1ce19687d132fe29051dca629d164e2c4958ba141d5f4133a33f0688f",
        "resemble_enhance/README.md":
            "ed899973c9d69c239bfc3d54e69c1cbf9fb3b0284677ba6b42189330b175cb2a",
        "resemble_enhance/LICENSE":
            "f4f7ca80af15e1d06a99e92e268b4294b116c71e1ca10d7bcc02c36ff22b94b7",
    }

    from voice_inference.enhance import ENHANCE_MODEL_SUBDIRS, RESTORE_DIR, RESTORE_MODEL_FILES

    targets = {item.target for item in downloads}
    for relative in RESTORE_MODEL_FILES:
        assert (RESTORE_DIR / relative).as_posix() in targets
    assert ENHANCE_MODEL_SUBDIRS["restore"] == "resemble_enhance"


def test_deepfilternet_layout_matches_what_the_enhancer_loads():
    from voice_inference.enhance import DEEPFILTERNET_DIR, DEEPFILTERNET_FILES

    downloads = plan_urls(json.loads(DEFAULT_MODELS_FILE.read_text()))
    targets = {t for item in downloads for t in item.files.values()}
    for relative in DEEPFILTERNET_FILES:
        assert (DEEPFILTERNET_DIR / relative).as_posix() in targets


def _zip_bytes(members: dict[str, bytes]) -> bytes:
    import io
    import zipfile

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for name, data in members.items():
            archive.writestr(name, data)
    return buffer.getvalue()


def test_build_urls_checks_the_sha256_and_unpacks_only_the_listed_members(tmp_path):
    import hashlib

    archive = _zip_bytes({"M/config.ini": b"[df]", "M/ckpt": b"weights", "M/other": b"x"})
    licence = b"MIT licence"
    sources = {"https://example.test/m.zip": archive, "https://example.test/LICENSE": licence}
    fetched: list[str] = []

    def fetch(url: str, dest: Path) -> None:
        fetched.append(url)
        dest.write_bytes(sources[url])

    config = {
        "models": [
            {
                "url": "https://example.test/m.zip",
                "sha256": hashlib.sha256(archive).hexdigest(),
                "extract": "zip",
                "files": {"M/config.ini": "dfn/M/config.ini", "M/ckpt": "dfn/M/checkpoints/ckpt"},
            },
            {
                "url": "https://example.test/LICENSE",
                "sha256": hashlib.sha256(licence).hexdigest(),
                "target": "dfn/LICENSE",
            },
        ]
    }
    out = tmp_path / "out"
    written = build_urls(plan_urls(config), out, tmp_path / "cache", fetch=fetch)

    assert written == ["dfn/M/config.ini", "dfn/M/checkpoints/ckpt", "dfn/LICENSE"]
    assert (out / "dfn/M/checkpoints/ckpt").read_bytes() == b"weights"
    assert (out / "dfn/LICENSE").read_bytes() == licence
    assert not (out / "dfn/M/other").exists()
    # A second run uses the verified cache instead of downloading again.
    build_urls(plan_urls(config), out, tmp_path / "cache", fetch=fetch)
    assert len(fetched) == 2


def test_build_urls_refuses_a_download_with_the_wrong_sha256(tmp_path):
    config = {"models": [{"url": "https://example.test/x", "sha256": "0" * 64, "target": "x"}]}

    def fetch(url: str, dest: Path) -> None:
        dest.write_bytes(b"tampered")

    with pytest.raises(ValueError, match="sha256"):
        build_urls(plan_urls(config), tmp_path / "out", tmp_path / "cache", fetch=fetch)
    assert not (tmp_path / "out" / "x").exists()


@pytest.mark.parametrize(
    "entry",
    [
        {"url": "http://example.test/x", "sha256": "0" * 64, "target": "x"},
        {"url": "https://example.test/x", "sha256": "abc", "target": "x"},
        {"url": "https://example.test/x", "sha256": "0" * 64},
        {"url": "https://example.test/x", "sha256": "0" * 64, "extract": "zip", "target": "x"},
        {"url": "https://example.test/x", "sha256": "0" * 64, "extract": "tar", "files": {"a": "b"}},
    ],
)
def test_plan_urls_rejects_malformed_entries(entry):
    with pytest.raises(ValueError):
        plan_urls({"models": [entry]})


def test_plan_puts_a_cache_under_a_custom_root():
    config = {
        "models": [
            {
                "repository": "ResembleAI/chatterbox",
                "revision": "c" * 40,
                "huggingface_cache": "chatterbox/",
                "files": {"Cangjie5_TC.json": None},
            }
        ]
    }
    files, extras = plan(config)
    cache = "chatterbox/models--ResembleAI--chatterbox"
    assert [f.target for f in files] == [f"{cache}/snapshots/{'c' * 40}/Cangjie5_TC.json"]
    assert extras == {f"{cache}/refs/main": "c" * 40}


def test_plan_rejects_a_malformed_cache_setting():
    config = {
        "models": [
            {"repository": "x/y", "revision": "c" * 40, "huggingface_cache": 1, "files": {"a": None}}
        ]
    }
    with pytest.raises(ValueError, match="huggingface_cache"):
        plan(config)


def test_pinned_models_use_full_commit_hashes():
    for model in (m for m in json.loads(DEFAULT_MODELS_FILE.read_text())["models"] if "repository" in m):
        assert len(model["revision"]) == 40, model["repository"]


class FakeS3Uploads:
    def __init__(self, existing: dict[str, int]) -> None:
        self.existing = existing
        self.uploaded: list[tuple[str, str, str]] = []

    def get_paginator(self, name: str):
        assert name == "list_objects_v2"
        return self

    def paginate(self, Bucket: str, Prefix: str):  # noqa: N803 (boto3 names)
        contents = [{"Key": k, "Size": v} for k, v in self.existing.items() if k.startswith(Prefix)]
        yield {"Contents": contents} if contents else {}

    def upload_file(self, filename: str, bucket: str, key: str) -> None:
        self.uploaded.append((filename, bucket, key))


def test_upload_to_s3_skips_files_already_in_the_bucket(tmp_path):
    (tmp_path / "f5-tts").mkdir()
    (tmp_path / "f5-tts" / "model.safetensors").write_bytes(b"12345")
    (tmp_path / "f5-tts" / "vocab.txt").write_bytes(b"abc")
    client = FakeS3Uploads({"models/v1/f5-tts/model.safetensors": 5, "models/v1/f5-tts/vocab.txt": 1})

    count = upload(
        tmp_path, ["f5-tts/model.safetensors", "f5-tts/vocab.txt"], "s3://echoforge-models/models/v1", client=client
    )

    assert count == 1
    assert client.uploaded == [(str(tmp_path / "f5-tts" / "vocab.txt"), "echoforge-models", "models/v1/f5-tts/vocab.txt")]


def test_upload_to_an_empty_s3_bucket(tmp_path):
    (tmp_path / "vocab.txt").write_bytes(b"abc")
    client = FakeS3Uploads({})

    assert upload(tmp_path, ["vocab.txt"], "s3://echoforge-models", client=client) == 1
    assert client.uploaded == [(str(tmp_path / "vocab.txt"), "echoforge-models", "vocab.txt")]
