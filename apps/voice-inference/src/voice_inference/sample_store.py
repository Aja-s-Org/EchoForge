"""Voice sample and result objects in the samples bucket."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, Protocol

from .model_store import parse_s3_uri


class SampleStorage(Protocol):
    def download(self, key: str) -> bytes: ...

    def upload(self, key: str, data: bytes, content_type: str) -> None: ...

    def delete(self, key: str) -> None:
        """Remove an object this worker wrote for a job that failed meanwhile (#132)."""
        ...


class S3SampleStorage:
    """S3 implementation. boto3 is imported lazily so fakes need no client library."""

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
    """Build the samples-bucket client from the environment."""
    bucket = env.get("ECHOFORGE_SAMPLES_BUCKET", "")
    provider = (env.get("CLOUD_PROVIDER") or "aws").strip().lower()
    if provider != "aws":
        raise ValueError(f"CLOUD_PROVIDER must be aws, not {provider!r}")
    return S3SampleStorage(bucket)
