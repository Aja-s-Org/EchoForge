"""Settings tests."""

from pathlib import Path

from voice_inference.config import Settings


def test_defaults_follow_the_model_dir_layout():
    settings = Settings.from_env({})
    assert settings.model_dir == Path("/models")
    assert settings.model_bucket is None
    assert settings.chatterbox_dir == Path("/models/chatterbox")
    assert settings.max_sample_bytes == 50 * 1024 * 1024
    assert settings.max_text_chars == 5000
    assert settings.port == 8080
    assert settings.chunk_max_chars == 250


def test_environment_overrides():
    settings = Settings.from_env(
        {
            "MODEL_DIR": "/data",
            "MODEL_BUCKET": "s3://bucket/models",
            "VOICE_SAMPLE_MAX_BYTES": "1024",
            "PORT": "9000",
            "VOICE_CHUNK_MAX_CHARS": "120",
        }
    )
    assert settings.model_bucket == "s3://bucket/models"
    assert settings.chatterbox_dir == Path("/data/chatterbox")
    assert settings.max_sample_bytes == 1024
    assert settings.port == 9000
    assert settings.chunk_max_chars == 120
    assert Settings.from_env({"CHATTERBOX_DIR": "/elsewhere"}).chatterbox_dir == Path("/elsewhere")


def test_empty_bucket_means_no_bucket():
    assert Settings.from_env({"MODEL_BUCKET": ""}).model_bucket is None


def test_device_defaults_to_cpu_and_reads_voice_device() -> None:
    assert Settings.from_env({}).device == "cpu"
    assert Settings.from_env({"VOICE_DEVICE": " CUDA "}).device == "cuda"
