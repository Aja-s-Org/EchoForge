"""Service settings, read from environment variables."""

from __future__ import annotations

import os
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

from .chunking import DEFAULT_MAX_CHARS


@dataclass(frozen=True)
class Settings:
    """Where the model files live and how requests are limited.

    The model directory mirrors the layout of the models bucket:

        <model_dir>/chatterbox/t3_mtl23ls_v3.safetensors   Multilingual V3 text-to-speech model
        <model_dir>/chatterbox/s3gen.pt                    speech decoder
        <model_dir>/chatterbox/ve.pt                       voice encoder
        <model_dir>/chatterbox/grapheme_mtl_merged_expanded_v1.json   text tokenizer
        <model_dir>/chatterbox/models--ResembleAI--chatterbox/        Hugging Face cache
                                                                      holding Cangjie5_TC.json,
                                                                      for Chinese
    """

    model_dir: Path
    model_bucket: str | None
    chatterbox_dir: Path
    max_sample_bytes: int
    max_text_chars: int
    port: int
    # "cpu" for CPU workers; "cuda" for Vertex AI or ECS GPU workers (#52/#73).
    device: str = "cpu"
    # Longest piece of text per Chatterbox generation (chunking.py).
    chunk_max_chars: int = DEFAULT_MAX_CHARS

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> Settings:
        env = os.environ if env is None else env
        model_dir = Path(env.get("MODEL_DIR", "/models"))
        return cls(
            model_dir=model_dir,
            model_bucket=env.get("MODEL_BUCKET") or None,
            chatterbox_dir=Path(env.get("CHATTERBOX_DIR", model_dir / "chatterbox")),
            max_sample_bytes=int(env.get("VOICE_SAMPLE_MAX_BYTES", 50 * 1024 * 1024)),
            max_text_chars=int(env.get("MAX_TEXT_CHARS", 5000)),
            port=int(env.get("PORT", 8080)),
            device=(env.get("VOICE_DEVICE") or "cpu").strip().lower(),
            chunk_max_chars=max(1, int(env.get("VOICE_CHUNK_MAX_CHARS") or DEFAULT_MAX_CHARS)),
        )
