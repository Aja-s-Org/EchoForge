"""Bucket sync tests with a fake storage client."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import pytest

from voice_inference import model_store
from voice_inference.model_store import parse_bucket_uri, parse_gcs_uri, parse_s3_uri, sync_from_gcs, sync_from_s3


@dataclass
class FakeBlob:
    name: str
    content: bytes = b""

    @property
    def size(self) -> int:
        return len(self.content)

    def download_to_filename(self, filename: str) -> None:
        Path(filename).write_bytes(self.content)


class FakeClient:
    def __init__(self, blobs: list[FakeBlob]) -> None:
        self.blobs = blobs
        self.listed: list[tuple[str, str]] = []

    def list_blobs(self, bucket: str, prefix: str):
        self.listed.append((bucket, prefix))
        return [blob for blob in self.blobs if blob.name.startswith(prefix)]


@pytest.mark.parametrize(
    ("uri", "expected"),
    [
        ("gs://models", ("models", "")),
        ("gs://models/", ("models", "")),
        ("gs://models/f5-tts/v1", ("models", "f5-tts/v1/")),
        ("gs://models/f5-tts/v1/", ("models", "f5-tts/v1/")),
    ],
)
def test_parses_gcs_uris(uri, expected):
    assert parse_gcs_uri(uri) == expected


@pytest.mark.parametrize("uri", ["s3://models/x", "/models", "gs://", "gs:///prefix"])
def test_rejects_non_gcs_uris(uri):
    with pytest.raises(ValueError):
        parse_gcs_uri(uri)


def test_downloads_objects_under_prefix_keeping_layout(tmp_path):
    client = FakeClient(
        [
            FakeBlob("v1/f5-tts/model.safetensors", b"weights"),
            FakeBlob("v1/vocos/config.yaml", b"cfg"),
            FakeBlob("v1/vocos/", b""),  # directory placeholder
            FakeBlob("other/file", b"ignored"),
        ]
    )

    count = sync_from_gcs("gs://models/v1", tmp_path, client=client)

    assert count == 2
    assert client.listed == [("models", "v1/")]
    assert (tmp_path / "f5-tts" / "model.safetensors").read_bytes() == b"weights"
    assert (tmp_path / "vocos" / "config.yaml").read_bytes() == b"cfg"
    assert not (tmp_path / "file").exists()


def test_skips_files_already_present_with_same_size(tmp_path):
    (tmp_path / "f5-tts").mkdir()
    (tmp_path / "f5-tts" / "model.safetensors").write_bytes(b"weights")
    (tmp_path / "f5-tts" / "vocab.txt").write_bytes(b"old")
    client = FakeClient(
        [FakeBlob("f5-tts/model.safetensors", b"weights"), FakeBlob("f5-tts/vocab.txt", b"newer vocab")]
    )

    count = sync_from_gcs("gs://models", tmp_path, client=client)

    assert count == 1
    assert (tmp_path / "f5-tts" / "vocab.txt").read_bytes() == b"newer vocab"


@pytest.mark.parametrize("name", ["v1/../escape.txt", "v1/a/../../escape.txt"])
def test_refuses_object_names_that_escape_the_model_dir(tmp_path, name):
    client = FakeClient([FakeBlob(name, b"x")])
    with pytest.raises(ValueError, match="unsafe"):
        sync_from_gcs("gs://models/v1", tmp_path / "models", client=client)
    assert not (tmp_path / "escape.txt").exists()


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
    assert parse_bucket_uri("gs://b/p") == ("gs", "b", "p/")
    assert parse_bucket_uri("s3://b/p") == ("s3", "b", "p/")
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


def test_sync_models_picks_the_store_by_scheme(tmp_path, monkeypatch):
    calls: list[tuple[str, str]] = []
    monkeypatch.setattr(model_store, "sync_from_gcs", lambda uri, dest: calls.append(("gcs", uri)) or 1)
    monkeypatch.setattr(model_store, "sync_from_s3", lambda uri, dest: calls.append(("s3", uri)) or 2)

    assert model_store.sync_models("gs://b/m", tmp_path) == 1
    assert model_store.sync_models("s3://b/m", tmp_path) == 2
    assert calls == [("gcs", "gs://b/m"), ("s3", "s3://b/m")]
