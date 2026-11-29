"""Load and validate the shared JSON schemas in ``docs/``.

The TypeScript job store and the Python worker both validate against these
files, so the two languages cannot drift apart silently. The directory is
found relative to the installed package, which is copied next to ``docs/`` in
the Docker image.
"""

from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path
from typing import Any

from jsonschema import Draft7Validator


def _docs_dir() -> Path:
    for parent in Path(__file__).resolve().parents:
        candidate = parent / "docs"
        if (candidate / "job-schema.json").is_file():
            return candidate
    raise FileNotFoundError("Could not find the shared docs/ directory")


DOCS_DIR = _docs_dir()


@lru_cache(maxsize=None)
def load_schema(filename: str) -> dict[str, Any]:
    """Return one of the shared schemas, cached for the life of the process."""
    with (DOCS_DIR / filename).open(encoding="utf-8") as stream:
        return json.load(stream)


def validate(instance: Any, filename: str) -> None:
    """Raise ``jsonschema.ValidationError`` if ``instance`` breaks the schema."""
    Draft7Validator(load_schema(filename)).validate(instance)


def validate_job(document: Any) -> None:
    validate(document, "job-schema.json")


def validate_event(event: Any) -> None:
    validate(event, "job-event-schema.json")
