"""Copy model files from a Google Cloud Storage or Amazon S3 bucket to local disk."""

from __future__ import annotations

import logging
from pathlib import Path, PurePosixPath
from typing import Any

logger = logging.getLogger(__name__)

_SCHEMES = ("gs://", "s3://")


def parse_bucket_uri(uri: str) -> tuple[str, str, str]:
    """Split gs://bucket/prefix or s3://bucket/prefix into ("gs", "bucket", "prefix/")."""
    scheme = next((s for s in _SCHEMES if uri.startswith(s)), None)
    if scheme is None:
        raise ValueError(f"Expected a gs:// or s3:// URI, got {uri!r}")
    bucket, _, prefix = uri[len(scheme) :].partition("/")
    if not bucket:
        raise ValueError(f"No bucket name in {uri!r}")
    prefix = prefix.strip("/")
    return scheme[:2], bucket, f"{prefix}/" if prefix else ""


def parse_gcs_uri(uri: str) -> tuple[str, str]:
    """Split gs://bucket/some/prefix into ("bucket", "some/prefix/")."""
    if not uri.startswith("gs://"):
        raise ValueError(f"Expected a gs:// URI, got {uri!r}")
    _, bucket, prefix = parse_bucket_uri(uri)
    return bucket, prefix


def parse_s3_uri(uri: str) -> tuple[str, str]:
    """Split s3://bucket/some/prefix into ("bucket", "some/prefix/")."""
    if not uri.startswith("s3://"):
        raise ValueError(f"Expected an s3:// URI, got {uri!r}")
    _, bucket, prefix = parse_bucket_uri(uri)
    return bucket, prefix


def _local_path(dest: Path, relative: str) -> Path:
    """Resolve a bucket-relative name under dest, refusing names that escape it."""
    parts = PurePosixPath(relative).parts
    if not parts or any(part in ("..", "") for part in parts) or PurePosixPath(relative).is_absolute():
        raise ValueError(f"Refusing unsafe object name {relative!r}")
    return dest.joinpath(*parts)


def sync_from_gcs(uri: str, dest: Path, client: Any = None) -> int:
    """Download every object under the URI's prefix into dest.

    Files that already exist locally with the same size are skipped, so a
    restarted instance with a warm disk doesn't download them again.
    Returns the number of files downloaded.
    """
    bucket_name, prefix = parse_gcs_uri(uri)
    if client is None:
        from google.cloud import storage  # imported lazily so tests don't need it

        client = storage.Client()

    downloaded = 0
    for blob in client.list_blobs(bucket_name, prefix=prefix):
        relative = blob.name[len(prefix) :]
        if not relative or relative.endswith("/"):
            continue  # the prefix itself or a "directory" placeholder
        target = _local_path(dest, relative)
        if target.exists() and target.stat().st_size == blob.size:
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        blob.download_to_filename(str(target))
        downloaded += 1
        logger.info("Downloaded %s (%d bytes)", relative, blob.size)
    return downloaded


def sync_from_s3(uri: str, dest: Path, client: Any = None) -> int:
    """S3 counterpart of sync_from_gcs, with the same skip-if-same-size rule."""
    bucket_name, prefix = parse_s3_uri(uri)
    if client is None:
        import boto3  # imported lazily so tests and GCP images don't need it

        client = boto3.client("s3")

    downloaded = 0
    paginator = client.get_paginator("list_objects_v2")
    for page in paginator.paginate(Bucket=bucket_name, Prefix=prefix):
        for obj in page.get("Contents", []):
            key, size = obj["Key"], obj["Size"]
            relative = key[len(prefix) :]
            if not relative or relative.endswith("/"):
                continue
            target = _local_path(dest, relative)
            if target.exists() and target.stat().st_size == size:
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            client.download_file(bucket_name, key, str(target))
            downloaded += 1
            logger.info("Downloaded %s (%d bytes)", relative, size)
    return downloaded


def sync_models(uri: str, dest: Path) -> int:
    """Copy models from MODEL_BUCKET, choosing the store by the URI's scheme."""
    scheme, _, _ = parse_bucket_uri(uri)
    return sync_from_s3(uri, dest) if scheme == "s3" else sync_from_gcs(uri, dest)
