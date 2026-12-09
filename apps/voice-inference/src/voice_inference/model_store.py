"""Copy model files from an Amazon S3 bucket to local disk."""

from __future__ import annotations

import logging
from pathlib import Path, PurePosixPath
from typing import Any, Callable, Collection

logger = logging.getLogger(__name__)

_SCHEMES = ("s3://",)


def parse_bucket_uri(uri: str) -> tuple[str, str, str]:
    """Split s3://bucket/prefix into ("s3", "bucket", "prefix/")."""
    scheme = next((s for s in _SCHEMES if uri.startswith(s)), None)
    if scheme is None:
        raise ValueError(f"Expected an s3:// URI, got {uri!r}")
    bucket, _, prefix = uri[len(scheme) :].partition("/")
    if not bucket:
        raise ValueError(f"No bucket name in {uri!r}")
    prefix = prefix.strip("/")
    return scheme[:2], bucket, f"{prefix}/" if prefix else ""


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


def sync_from_s3(
    uri: str,
    dest: Path,
    client: Any = None,
    skip_dirs: Collection[str] = (),
) -> int:
    """Download every object under the URI's prefix into dest.

    Files that already exist locally with the same size are skipped, so a
    restarted instance with a warm disk doesn't download them again. Objects
    whose first path part is in ``skip_dirs`` are not downloaded at all.
    Returns the number of files downloaded.
    """
    bucket_name, prefix = parse_s3_uri(uri)
    if client is None:
        import boto3  # imported lazily so tests don't need it

        client = boto3.client("s3")

    downloaded = 0
    paginator = client.get_paginator("list_objects_v2")
    for page in paginator.paginate(Bucket=bucket_name, Prefix=prefix):
        for obj in page.get("Contents", []):
            key, size = obj["Key"], obj["Size"]
            relative = key[len(prefix) :]
            if not relative or relative.endswith("/"):
                continue
            if PurePosixPath(relative).parts[0] in skip_dirs:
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
    """Copy models from MODEL_BUCKET into dest."""
    return sync_from_s3(uri, dest)


def sync_models_except(skip_dirs: Collection[str]) -> Callable[[str, Path], int]:
    """sync_models, leaving out the top-level directories in ``skip_dirs``."""

    def sync(uri: str, dest: Path) -> int:
        return sync_from_s3(uri, dest, skip_dirs=skip_dirs)

    return sync
