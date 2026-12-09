"""Bucket sync tests with a fake S3 client."""

from __future__ import annotations

from pathlib import Path

import pytest

from voice_inference import model_store
from voice_inference.model_store import parse_bucket_uri, parse_s3_uri, sync_from_s3


class FakeS3:
    """Enough of a boto3 S3 client for listing (paginated) and downloads."""

    def __init__(self, objects: dict[str, bytes], page_size: int = 2) -> None:
        self.objects = objects
        self.page_size = page_size
        self.listed: list[tuple[str, str]] = []
        self.downloaded: list[str] = []

    def get_paginator(self, name: str):
        assert name == "list_objects_v2"
        return self

    def paginate(self, Bucket: str, Prefix: str):  # noqa: N803 (boto3 names)
        self.listed.append((Bucket, Prefix))
        keys = sorted(k for k in self.objects if k.startswith(Prefix))
        for start in range(0, len(keys), self.page_size):
            chunk = keys[start : start + self.page_size]
            yield {"Contents": [{"Key": k, "Size": len(self.objects[k])} for k in chunk]}
        if not keys:
            yield {}  # S3 omits Contents on an empty listing

    def download_file(self, bucket: str, key: str, filename: str) -> None:
        self.downloaded.append(key)
        Path(filename).write_bytes(self.objects[key])


@pytest.mark.parametrize(
    ("uri", "expected"),
    [
        ("s3://models", ("models", "")),
        ("s3://models/f5-tts/v1/", ("models", "f5-tts/v1/")),
    ],
)
def test_parses_s3_uris(uri, expected):
    assert parse_s3_uri(uri) == expected


@pytest.mark.parametrize("uri", ["gs://models/x", "s3://", "s3:///prefix", "models"])
def test_rejects_non_s3_uris(uri):
    with pytest.raises(ValueError):
        parse_s3_uri(uri)


def test_parse_bucket_uri_names_the_scheme():
    assert parse_bucket_uri("s3://b/p") == ("s3", "b", "p/")
    with pytest.raises(ValueError):
        parse_bucket_uri("gs://b/p")
    with pytest.raises(ValueError):
        parse_bucket_uri("https://b/p")


def test_s3_sync_downloads_every_page_keeping_layout(tmp_path):
    client = FakeS3(
        {
            "models/v1/f5-tts/model.safetensors": b"weights",
            "models/v1/f5-tts/vocab.txt": b"vocab",
            "models/v1/vocos/config.yaml": b"cfg",
            "models/v1/vocos/": b"",  # folder placeholder from the console
            "models/other/file": b"ignored",
        }
    )

    count = sync_from_s3("s3://bucket/models/v1", tmp_path, client=client)

    assert count == 3
    assert client.listed == [("bucket", "models/v1/")]
    assert (tmp_path / "f5-tts" / "model.safetensors").read_bytes() == b"weights"
    assert (tmp_path / "vocos" / "config.yaml").read_bytes() == b"cfg"
    assert not (tmp_path / "file").exists()


def test_s3_sync_skips_files_already_present_with_same_size(tmp_path):
    (tmp_path / "f5-tts").mkdir()
    (tmp_path / "f5-tts" / "model.safetensors").write_bytes(b"weights")
    client = FakeS3({"f5-tts/model.safetensors": b"weights", "f5-tts/vocab.txt": b"vocab"})

    assert sync_from_s3("s3://bucket", tmp_path, client=client) == 1
    assert client.downloaded == ["f5-tts/vocab.txt"]


def test_s3_sync_refuses_keys_that_escape_the_model_dir(tmp_path):
    client = FakeS3({"v1/../escape.txt": b"x"})
    with pytest.raises(ValueError, match="unsafe"):
        sync_from_s3("s3://bucket/v1", tmp_path / "models", client=client)
    assert not (tmp_path / "escape.txt").exists()


def test_s3_sync_leaves_out_skipped_top_level_dirs(tmp_path):
    client = FakeS3(
        {
            "v2/deepfilternet/model": b"df",
            "v2/melbandroformer/model.ckpt": b"big",
            "v2/chatterbox/melbandroformer/kept": b"nested",
        }
    )

    count = sync_from_s3("s3://bucket/v2", tmp_path, client=client, skip_dirs={"melbandroformer"})

    assert count == 2
    assert "v2/melbandroformer/model.ckpt" not in client.downloaded
    assert (tmp_path / "chatterbox" / "melbandroformer" / "kept").exists()


def test_sync_models_except_passes_the_skipped_dirs(tmp_path, monkeypatch):
    calls: list[tuple[str, Path, object]] = []
    monkeypatch.setattr(
        model_store,
        "sync_from_s3",
        lambda uri, dest, skip_dirs=(): calls.append((uri, dest, skip_dirs)) or 1,
    )

    assert model_store.sync_models_except({"x"})("s3://b/m", tmp_path) == 1
    assert calls == [("s3://b/m", tmp_path, {"x"})]


def test_sync_models_copies_from_s3(tmp_path, monkeypatch):
    calls: list[tuple[str, Path]] = []
    monkeypatch.setattr(model_store, "sync_from_s3", lambda uri, dest: calls.append((uri, dest)) or 2)

    assert model_store.sync_models("s3://b/m", tmp_path) == 2
    assert calls == [("s3://b/m", tmp_path)]
