"""Voice sample and result objects in the samples bucket."""

from __future__ import annotations

from typing import Any, Protocol

from .model_store import parse_gcs_uri


class SampleStorage(Protocol):
    def download(self, key: str) -> bytes: ...

    def upload(self, key: str, data: bytes, content_type: str) -> None: ...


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

    def _resolve(self, key: str) -> tuple[str, str]:
        if key.startswith("gs://"):
            bucket, prefix = parse_gcs_uri(key)
            return bucket, prefix.rstrip("/")
        return self._bucket_name, key.lstrip("/")
