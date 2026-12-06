"""Voice sample and result objects in the samples bucket."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, Protocol

from .model_store import parse_gcs_uri, parse_s3_uri


class SampleStorage(Protocol):
    def download(self, key: str) -> bytes: ...

    def upload(self, key: str, data: bytes, content_type: str) -> None: ...

    def delete(self, key: str) -> None:
        """Remove an object this worker wrote for a job that failed meanwhile (#132)."""
        ...


class GcsSampleStorage:
    """GCS implementation, lazily imported so fakes need no client library."""

    def __init__(self, bucket_name: str, *, client: Any = None) -> None:
        if not bucket_name:
            raise ValueError("ECHOFORGE_SAMPLES_BUCKET is required")
        self._bucket_name = bucket_name
        self._client = client

    @property
    def client(self) -> Any:
        if self._client is None:
            from google.cloud import storage

            self._client = storage.Client()
        return self._client

    def download(self, key: str) -> bytes:
        bucket_name, object_name = self._resolve(key)
        return self.client.bucket(bucket_name).blob(object_name).download_as_bytes()

    def upload(self, key: str, data: bytes, content_type: str) -> None:
        bucket_name, object_name = self._resolve(key)
        self.client.bucket(bucket_name).blob(object_name).upload_from_string(
            data, content_type=content_type
        )

    def delete(self, key: str) -> None:
        bucket_name, object_name = self._resolve(key)
        self.client.bucket(bucket_name).blob(object_name).delete()

    def _resolve(self, key: str) -> tuple[str, str]:
        if key.startswith("gs://"):
            bucket, prefix = parse_gcs_uri(key)
            return bucket, prefix.rstrip("/")
        return self._bucket_name, key.lstrip("/")


class S3SampleStorage:
    """S3 implementation. boto3 is imported lazily, like the GCS client."""

    def __init__(self, bucket_name: str, *, client: Any = None) -> None:
        if not bucket_name:
            raise ValueError("ECHOFORGE_SAMPLES_BUCKET is required")
        self._bucket_name = bucket_name
        self._client = client

    @property
    def client(self) -> Any:
        if self._client is None:
            import boto3

            self._client = boto3.client("s3")
        return self._client

    def download(self, key: str) -> bytes:
        bucket_name, object_name = self._resolve(key)
        response = self.client.get_object(Bucket=bucket_name, Key=object_name)
        return response["Body"].read()

    def upload(self, key: str, data: bytes, content_type: str) -> None:
        bucket_name, object_name = self._resolve(key)
        self.client.put_object(Bucket=bucket_name, Key=object_name, Body=data, ContentType=content_type)

    def delete(self, key: str) -> None:
        bucket_name, object_name = self._resolve(key)
        self.client.delete_object(Bucket=bucket_name, Key=object_name)

    def _resolve(self, key: str) -> tuple[str, str]:
        if key.startswith("s3://"):
            bucket, prefix = parse_s3_uri(key)
            return bucket, prefix.rstrip("/")
        return self._bucket_name, key.lstrip("/")


def sample_storage_from_env(env: Mapping[str, str]) -> SampleStorage:
    """S3 when CLOUD_PROVIDER is aws, otherwise GCS (the existing deployment)."""
    bucket = env.get("ECHOFORGE_SAMPLES_BUCKET", "")
    provider = (env.get("CLOUD_PROVIDER") or "gcp").strip().lower()
    if provider == "aws":
        return S3SampleStorage(bucket)
    if provider == "gcp":
        return GcsSampleStorage(bucket)
    raise ValueError(f"CLOUD_PROVIDER must be aws or gcp, not {provider!r}")
