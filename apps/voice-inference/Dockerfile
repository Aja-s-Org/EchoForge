# syntax=docker/dockerfile:1
# Build from the repository root after `nx run voice-inference:build-chatterbox`
# has built the Chatterbox wheel into dist/third_party/chatterbox/wheel.
# Multi-architecture: Fargate runs the CPU task on x86 or Graviton
# (voice_cpu_architecture); every dependency has a linux/arm64 wheel.

FROM docker.io/rust:1.83.0-slim-bookworm AS rust

# DeepFilterNet3's feature library (#162). PyPI has no Python 3.12 wheel of
# DeepFilterLib 0.5.6, so build one from its sdist with the Rust toolchain
# above (its Cargo.lock pins the crates); only the wheel reaches the image.
FROM docker.io/python:3.12-slim-bookworm AS deepfilterlib
COPY --from=rust /usr/local/cargo /usr/local/cargo
COPY --from=rust /usr/local/rustup /usr/local/rustup
ENV CARGO_HOME=/usr/local/cargo \
  RUSTUP_HOME=/usr/local/rustup \
  PATH=/usr/local/cargo/bin:$PATH
RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential \
  && rm -rf /var/lib/apt/lists/*
# The wheel maturin builds carries no licence file, so the sdist's licence
# texts (MIT or Apache-2.0) are kept for the image as well. The sdist is
# pinned by its PyPI sha256; pip fails the build if the download differs.
RUN echo 'deepfilterlib==0.5.6 --hash=sha256:38fa2334c5b19385ca1f747ca9636f8016119005b3a12046d56ddc054a3807e5' > /tmp/deepfilterlib.txt \
  && pip download --no-cache-dir --no-deps --no-binary deepfilterlib --require-hashes --dest /sdist -r /tmp/deepfilterlib.txt \
  && pip wheel --no-cache-dir --no-deps --wheel-dir /wheels /sdist/*.tar.gz \
  && mkdir -p /licenses \
  && tar -xzf /sdist/*.tar.gz -C /licenses --strip-components=1 \
    --wildcards --no-wildcards-match-slash '*/LICENSE-MIT' '*/LICENSE-APACHE' \
  && test -s /licenses/LICENSE-MIT && test -s /licenses/LICENSE-APACHE

FROM docker.io/python:3.12-slim-bookworm

# FFmpeg lets librosa decode MP3 and other compressed samples; libsndfile is
# used by soundfile.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg libsndfile1 \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Dependencies first so code changes don't reinstall PyTorch. PyTorch 2.6.0,
# the version Chatterbox pins, comes from the CPU-only index (Fargate has no
# GPU), which also keeps the CUDA libraries out of the image; the installed
# versions are then pinned as constraints so nothing pulls a CUDA build from
# PyPI. Chatterbox's wheel goes in with --no-deps (requirements.txt lists its
# dependencies, without gradio and the GPL-3.0 pykakasi). The wheel is
# bind-mounted, not copied. The checks at the end fail the build if a
# dependency is missing, Perth is absent, or Chatterbox itself won't import.
ARG TORCH_INDEX=https://download.pytorch.org/whl/cpu
COPY apps/voice-inference/requirements.txt ./
RUN --mount=type=bind,source=dist/third_party/chatterbox/wheel,target=/tmp/chatterbox-wheel \
  pip install --no-cache-dir --index-url "$TORCH_INDEX" torch==2.6.0 torchaudio==2.6.0 \
  && pip freeze | grep -E '^(torch|torchaudio)==' > /tmp/torch-constraints.txt \
  && cat /tmp/torch-constraints.txt \
  && pip install --no-cache-dir -c /tmp/torch-constraints.txt -r requirements.txt \
  && pip install --no-cache-dir --no-deps /tmp/chatterbox-wheel/*.whl \
  && python -c "import importlib.util as u; assert not any(u.find_spec(m) for m in ('pykakasi', 'gradio'))" \
  && python -c "import perth; assert perth.PerthImplicitWatermarker is not None, 'Perth did not load'" \
  && python -c "from chatterbox.mtl_tts import ChatterboxMultilingualTTS"

# DeepFilterNet3 for voice enhancement (#162; MIT or Apache-2.0). The Python
# package goes in with --no-deps: its metadata pins packaging<24, but it only
# needs what requirements.txt already lists (loguru, appdirs, requests, numpy,
# torch, torchaudio). The check fails the build if it will not import.
RUN --mount=type=bind,from=deepfilterlib,source=/wheels,target=/tmp/deepfilterlib-wheel \
  pip install --no-cache-dir --no-deps /tmp/deepfilterlib-wheel/*.whl deepfilternet==0.5.6 \
  && python -W ignore -c "from df.enhance import enhance, init_df; import libdf"
COPY --from=deepfilterlib /licenses/ /usr/share/licenses/deepfilterlib/

# Chinese text is segmented with pkuseg, which downloads its model on first
# use. Fetch it now (spacy-pkuseg checks its hash), so tasks start offline.
ENV PKUSEG_HOME=/opt/pkuseg
RUN python -c "import spacy_pkuseg; spacy_pkuseg.pkuseg()" \
  && chmod -R a+rX "$PKUSEG_HOME"

COPY apps/voice-inference/src ./src
# Shared job/event schemas are validated by both the API and the worker. Copy
# only them, not all of docs/, so a docs change keeps the image (and its
# inputs-<hash> tag, scripts/image-inputs.mjs) unchanged.
COPY docs/job-schema.json docs/job-event-schema.json ./docs/

# Model files are copied from MODEL_BUCKET into MODEL_DIR at startup; nothing
# is downloaded from Hugging Face at runtime. TQDM_DISABLE keeps Chatterbox's
# per-token progress bars out of the logs.
RUN useradd --system --uid 10001 --create-home app \
  && mkdir -p /models \
  && chown app /models
ENV PYTHONPATH=/app/src \
  PYTHONUNBUFFERED=1 \
  MODEL_DIR=/models \
  HF_HUB_OFFLINE=1 \
  TRANSFORMERS_OFFLINE=1 \
  TQDM_DISABLE=1 \
  PORT=8080
USER app

# Initialise DeepFilterNet the way the worker does (without the staged model)
# with nothing on the PATH, so loading code that shells out (DeepFilterNet's
# logger calls git at most log levels) fails the build, not every enhance job.
RUN env PATH=/nonexistent /usr/local/bin/python -W ignore -c \
  "from voice_inference.enhance import check_deepfilternet_init; check_deepfilternet_init()"
# The remove_music model's code (#169) must import with the installed
# einops, rotary-embedding-torch and beartype.
RUN python -W ignore -c "from voice_inference.roformer.mel_band_roformer import MelBandRoformer"
# Resemble Enhance is vendored with the training-only DeepSpeed imports removed.
RUN python -W ignore -c \
  "from voice_inference.resemble_enhance.enhancer.enhancer import Enhancer; from voice_inference.resemble_enhance.enhancer.hparams import HParams; assert Enhancer and HParams"

EXPOSE 8080
CMD ["python", "-m", "voice_inference"]
