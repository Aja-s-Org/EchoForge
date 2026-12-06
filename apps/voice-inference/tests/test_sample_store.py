"""Sample storage: S3 implementation and the provider switch."""

from __future__ import annotations

import io
from typing import Any

import pytest

from voice_inference.sample_store import GcsSampleStorage, S3SampleStorage, sample_storage_from_env


class FakeS3:
    def __init__(self) -> None:
        self.objects: dict[tuple[str, str], tuple[bytes, str]] = {}

    def get_object(self, Bucket: str, Key: str) -> dict[str, Any]:  # noqa: N803 (boto3 names)
        return {"Body": io.BytesIO(self.objects[(Bucket, Key)][0])}

    def put_object(self, Bucket: str, Key: str, Body: bytes, ContentType: str) -> None:  # noqa: N803
        self.objects[(Bucket, Key)] = (Body, ContentType)

    def delete_object(self, Bucket: str, Key: str) -> None:  # noqa: N803
        self.objects.pop((Bucket, Key), None)


def test_s3_deletes_an_object_the_worker_wrote():
    client = FakeS3()
    storage = S3SampleStorage("samples", client=client)
    storage.upload("voice_results/job-part0.wav", b"RIFF", "audio/wav")

    storage.delete("voice_results/job-part0.wav")

    assert client.objects == {}


def test_s3_round_trips_relative_keys_in_the_samples_bucket():
    client = FakeS3()
    storage = S3SampleStorage("samples", client=client)

    storage.upload("/voice_results/job.wav", b"RIFF", "audio/wav")

    assert client.objects[("samples", "voice_results/job.wav")] == (b"RIFF", "audio/wav")
    assert storage.download("voice_results/job.wav") == b"RIFF"


def test_s3_accepts_full_s3_uris_for_another_bucket():
    client = FakeS3()
    client.objects[("other", "uploads/a.wav")] = (b"sample", "audio/wav")

    assert S3SampleStorage("samples", client=client).download("s3://other/uploads/a.wav") == b"sample"


def test_s3_needs_a_bucket():
    with pytest.raises(ValueError, match="ECHOFORGE_SAMPLES_BUCKET"):
        S3SampleStorage("")


@pytest.mark.parametrize(
    ("env", "expected"),
    [
        ({"ECHOFORGE_SAMPLES_BUCKET": "b"}, GcsSampleStorage),
        ({"ECHOFORGE_SAMPLES_BUCKET": "b", "CLOUD_PROVIDER": "gcp"}, GcsSampleStorage),
        ({"ECHOFORGE_SAMPLES_BUCKET": "b", "CLOUD_PROVIDER": " AWS "}, S3SampleStorage),
    ],
)
def test_provider_switch(env, expected):
    assert isinstance(sample_storage_from_env(env), expected)


def test_provider_switch_rejects_unknown_providers():
    with pytest.raises(ValueError, match="CLOUD_PROVIDER"):
        sample_storage_from_env({"ECHOFORGE_SAMPLES_BUCKET": "b", "CLOUD_PROVIDER": "azure"})
