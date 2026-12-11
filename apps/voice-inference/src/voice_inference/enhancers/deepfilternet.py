"""DeepFilterNet3 (``denoise``, #162): the wrapper and its image-build check."""

from __future__ import annotations

import logging
import threading
from pathlib import Path
from typing import Any

import numpy as np

logger = logging.getLogger(__name__)

# DeepFilterNet3's own rate; it is trained on and only works at 48 kHz.
MODEL_SAMPLE_RATE = 48_000

# The model directory, relative to MODEL_DIR, as staged from models.json.
DEEPFILTERNET_DIR = Path("deepfilternet") / "DeepFilterNet3"
DEEPFILTERNET_FILES = (
    Path("config.ini"),
    Path("checkpoints") / "model_120.ckpt.best",
)


def init_deepfilternet(model_dir: Path, *, load_checkpoint: bool = True) -> tuple[Any, Any]:
    """DeepFilterNet's ``init_df`` for ``model_dir``: the model and its DF state.

    ``log_level="NONE"`` matters: at any other level DeepFilterNet's
    ``init_logger`` logs the git commit it runs from by calling ``git``, and
    the worker image has no git, so loading would fail with FileNotFoundError.
    With ``load_checkpoint=False`` the model is built from ``config.ini`` with
    random weights, which ``check_deepfilternet_init`` uses to exercise this
    path without the staged model.
    """
    from df.enhance import init_df

    model, state, _ = init_df(
        str(model_dir),
        post_filter=False,
        log_level="NONE",
        log_file=None,
        config_allow_defaults=True,
        epoch="best" if load_checkpoint else "none",
    )
    return model, state


def check_deepfilternet_init() -> None:
    """Initialise DeepFilterNet as the worker does, without the staged model.

    The image build runs this with ``git`` off the PATH, so a change that makes
    loading shell out again fails the build rather than every enhance job.
    """
    import tempfile

    with tempfile.TemporaryDirectory() as model_dir:
        # An empty config.ini means DeepFilterNet's default settings; no
        # checkpoint is loaded.
        (Path(model_dir) / "config.ini").touch()
        model, _ = init_deepfilternet(Path(model_dir), load_checkpoint=False)
    if model is None:
        raise RuntimeError("DeepFilterNet did not initialise")


class DeepFilterNetDenoiser:
    """DeepFilterNet3, loaded once and run one chunk at a time.

    ``model_dir`` holds ``config.ini`` and ``checkpoints/`` as unpacked from the
    pinned ``DeepFilterNet3.zip``. Nothing is downloaded at runtime.
    """

    sample_rate = MODEL_SAMPLE_RATE

    def __init__(self, model_dir: Path, device: str = "cpu", threads: int | None = None) -> None:
        self._model_dir = Path(model_dir)
        self._device = device
        self._threads = threads
        self._model: Any = None
        self._state: Any = None
        self._enhance: Any = None
        self._lock = threading.Lock()

    @property
    def ready(self) -> bool:
        return self._model is not None

    def load(self) -> None:
        for relative in DEEPFILTERNET_FILES:
            path = self._model_dir / relative
            if not path.is_file():
                raise FileNotFoundError(f"Model file missing: {path}")
        if self._device not in ("cpu", "cuda"):
            raise ValueError(f"VOICE_DEVICE must be cpu or cuda, not {self._device!r}")

        import torch

        if self._device == "cuda" and not torch.cuda.is_available():
            raise RuntimeError("VOICE_DEVICE is cuda but no CUDA GPU is visible")
        if self._threads:
            torch.set_num_threads(self._threads)
        # DeepFilterNet picks its device itself: CUDA when one is visible (the
        # GPU task), otherwise the CPU.
        from df.enhance import enhance

        model, state = init_deepfilternet(self._model_dir)
        model.eval()
        self._model, self._state, self._enhance = model, state, enhance
        logger.info("DeepFilterNet3 loaded from %s", self._model_dir)

    def process(self, audio: np.ndarray) -> np.ndarray:
        if self._model is None:
            raise RuntimeError("DeepFilterNet is not loaded")
        import torch

        tensor = torch.from_numpy(np.ascontiguousarray(audio, dtype=np.float32)).unsqueeze(0)
        with self._lock, torch.inference_mode():
            cleaned = self._enhance(self._model, self._state, tensor, pad=True)
        return cleaned.squeeze(0).detach().cpu().numpy().astype(np.float32)
