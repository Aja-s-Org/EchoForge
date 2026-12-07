"""Copy the pinned model files into the models bucket.

    python -m voice_inference.stage_models --bucket s3://BUCKET/models/v2

Reads models.json, downloads each file at its pinned commit (Hugging Face) or
pinned URL and sha256 (DeepFilterNet3, #162), arranges them in
the layout the service loads from (see the README), and uploads them under the
bucket prefix. Files already in the bucket with the same size are skipped, so
re-running is cheap. Needs credentials with write access to the bucket: an AWS
profile (`AWS_PROFILE`).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import logging
import shutil
import zipfile
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .model_store import parse_bucket_uri, parse_s3_uri

logger = logging.getLogger(__name__)

DEFAULT_MODELS_FILE = Path(__file__).resolve().parents[2] / "models.json"


@dataclass(frozen=True)
class StagedFile:
    repository: str
    revision: str
    filename: str
    target: str  # path relative to the model directory


DEFAULT_HF_CACHE_ROOT = "huggingface/hub"


def hf_cache_dir(repository: str, root: str = DEFAULT_HF_CACHE_ROOT) -> str:
    """Directory of a repo inside a Hugging Face cache rooted at ``root``."""
    return f"{root.strip('/')}/models--" + repository.replace("/", "--")


def _cache_root(model: dict[str, Any]) -> str | None:
    """Where a model's Hugging Face cache goes, or None for plain files.

    ``huggingface_cache`` is true for the default HF_HOME/hub layout, or a
    directory for a library that passes its own ``cache_dir``: Chatterbox
    looks Cangjie5_TC.json up in a cache inside its checkpoint directory.
    """
    cached = model.get("huggingface_cache", False)
    if cached is True:
        return DEFAULT_HF_CACHE_ROOT
    if isinstance(cached, str) and cached.strip("/"):
        return cached.strip("/")
    if cached:
        raise ValueError(f"huggingface_cache must be true or a directory: {model}")
    return None


@dataclass(frozen=True)
class UrlDownload:
    """A file pinned by URL and sha256 instead of a Hugging Face commit (#162).

    ``files`` maps archive members to targets when ``extract`` is "zip";
    otherwise the download itself goes to ``target``.
    """

    url: str
    sha256: str
    extract: str | None
    files: dict[str, str]
    target: str | None = None


def plan_urls(config: dict[str, Any]) -> list[UrlDownload]:
    """The models.json entries pinned by URL (those with ``url``)."""
    downloads: list[UrlDownload] = []
    for model in config["models"]:
        if "url" not in model:
            continue
        url, digest = model.get("url"), str(model.get("sha256") or "").lower()
        if not url or not str(url).startswith("https://"):
            raise ValueError(f"A URL entry needs an https:// url: {model}")
        if len(digest) != 64 or any(c not in "0123456789abcdef" for c in digest):
            raise ValueError(f"A URL entry needs a sha256 of 64 hex digits: {model}")
        extract = model.get("extract")
        if extract not in (None, "zip"):
            raise ValueError(f"extract must be zip or absent: {model}")
        files = dict(model.get("files") or {})
        target = model.get("target")
        if extract == "zip":
            if not files or not all(files.values()) or target:
                raise ValueError(f"A zip entry needs files (member -> target) and no target: {model}")
        elif not target or files:
            raise ValueError(f"A single-file URL entry needs a target and no files: {model}")
        downloads.append(UrlDownload(str(url), digest, extract, files, target))
    return downloads


def _fetch(url: str, dest: Path) -> None:
    """Download ``url`` to ``dest`` (the standard library is enough)."""
    import urllib.request

    with urllib.request.urlopen(url, timeout=120) as response, dest.open("wb") as out:  # noqa: S310 (https only)
        shutil.copyfileobj(response, out)


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def build_urls(
    downloads: list[UrlDownload],
    out_dir: Path,
    cache_dir: Path,
    fetch: Callable[[str, Path], None] = _fetch,
) -> list[str]:
    """Download, check and unpack the URL-pinned files under out_dir."""
    written: list[str] = []
    cache_dir.mkdir(parents=True, exist_ok=True)
    for item in downloads:
        source = cache_dir / item.sha256
        if not source.is_file() or _sha256(source) != item.sha256:
            logger.info("Downloading %s", item.url)
            fetch(item.url, source)
        actual = _sha256(source)
        if actual != item.sha256:
            source.unlink(missing_ok=True)
            raise ValueError(f"sha256 of {item.url} is {actual}, expected {item.sha256}")
        if item.extract == "zip":
            with zipfile.ZipFile(source) as archive:
                for member, target in item.files.items():
                    path = out_dir / target
                    path.parent.mkdir(parents=True, exist_ok=True)
                    with archive.open(member) as data, path.open("wb") as out:
                        shutil.copyfileobj(data, out)
                    written.append(target)
        else:
            assert item.target is not None
            path = out_dir / item.target
            path.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, path)
            written.append(item.target)
    return written


def plan(config: dict[str, Any]) -> tuple[list[StagedFile], dict[str, str]]:
    """List the files to stage, plus extra small files (path -> content) to write.

    Models marked huggingface_cache are laid out as a Hugging Face cache
    snapshot with refs/main pointing at the pinned revision, so libraries can
    load them by repo name with HF_HUB_OFFLINE=1. Entries pinned by URL are
    left to ``plan_urls``.
    """
    files: list[StagedFile] = []
    extras: dict[str, str] = {}
    for model in config["models"]:
        if "url" in model:
            continue
        repository, revision = model["repository"], model["revision"]
        if not repository or not revision:
            raise ValueError(f"Model entry needs repository and revision: {model}")
        root = _cache_root(model)
        for filename, target in model["files"].items():
            if root is not None:
                target = f"{hf_cache_dir(repository, root)}/snapshots/{revision}/{filename}"
            elif not target:
                raise ValueError(f"No target path for {repository}/{filename}")
            files.append(StagedFile(repository, revision, filename, target))
        if root is not None:
            extras[f"{hf_cache_dir(repository, root)}/refs/main"] = revision
    return files, extras


def build(
    config: dict[str, Any],
    out_dir: Path,
    cache_dir: Path,
    download: Callable[..., str] | None = None,
    fetch: Callable[[str, Path], None] = _fetch,
) -> list[str]:
    """Download the pinned files and lay them out under out_dir. Returns the relative paths.

    ``download`` fetches from Hugging Face, ``fetch`` the URL-pinned files.
    """
    if download is None:
        from huggingface_hub import hf_hub_download  # imported lazily so tests don't need it

        download = hf_hub_download

    files, extras = plan(config)
    written: list[str] = []
    for item in files:
        logger.info("Downloading %s/%s@%s", item.repository, item.filename, item.revision[:7])
        source = download(
            repo_id=item.repository, filename=item.filename, revision=item.revision, cache_dir=str(cache_dir)
        )
        target = out_dir / item.target
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)  # follows the cache's symlinks
        written.append(item.target)
    for relative, content in extras.items():
        target = out_dir / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)
        written.append(relative)
    written.extend(build_urls(plan_urls(config), out_dir, cache_dir / "url-downloads", fetch=fetch))
    return written


def upload(out_dir: Path, relative_paths: list[str], uri: str, client: Any = None) -> int:
    """Upload files to s3://bucket/prefix, skipping ones already there with the same size."""
    return upload_s3(out_dir, relative_paths, uri, client)


def upload_s3(out_dir: Path, relative_paths: list[str], uri: str, client: Any = None) -> int:
    """S3 counterpart of upload, with the same skip-if-same-size rule."""
    bucket_name, prefix = parse_s3_uri(uri)
    if client is None:
        import boto3

        client = boto3.client("s3")

    existing: dict[str, int] = {}
    for page in client.get_paginator("list_objects_v2").paginate(Bucket=bucket_name, Prefix=prefix):
        for obj in page.get("Contents", []):
            existing[obj["Key"]] = obj["Size"]
    uploaded = 0
    for relative in relative_paths:
        path = out_dir / relative
        key = prefix + relative
        if existing.get(key) == path.stat().st_size:
            logger.info("Already in bucket: %s", relative)
            continue
        logger.info("Uploading %s (%d bytes)", relative, path.stat().st_size)
        client.upload_file(str(path), bucket_name, key)
        uploaded += 1
    return uploaded


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--bucket", required=True, help="s3://bucket/prefix to upload to (the service's MODEL_BUCKET)")
    parser.add_argument("--models", type=Path, default=DEFAULT_MODELS_FILE, help="pinned models file")
    parser.add_argument("--work-dir", type=Path, default=Path("dist/models-staging"), help="local staging directory")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")

    parse_bucket_uri(args.bucket)  # fail early on a bad URI
    config = json.loads(args.models.read_text())
    out_dir = args.work_dir / "models"
    written = build(config, out_dir, cache_dir=args.work_dir / "hf-cache")
    count = upload(out_dir, written, args.bucket)
    logger.info("Uploaded %d of %d files to %s", count, len(written), args.bucket)


if __name__ == "__main__":
    main()
