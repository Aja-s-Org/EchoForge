#!/usr/bin/env python3
"""Quality evaluation of clone sample cleanup on public proxy data (#175).

Does denoising the speaker's sample (``clean_sample_file``, DeepFilterNet3)
before cloning help clones of noisy and music-backed samples, and does it hurt
clones of samples that are already clean? Results are in
docs/performance/sample-cleanup.md.

Only openly licensed public recordings are used, never user uploads:

- Speech: LibriSpeech test-clean (CC BY 4.0), read from the Hugging Face copy
  ``openslr/librispeech_asr`` at a pinned revision.
- Noise: public-domain ambience from Wikimedia Commons.
- Music: public-domain piano recordings from Wikimedia Commons.

Everything this downloads or writes (sources, models, recordings, clones,
scores) stays in ``--work-dir`` W: keep it out of the repository and delete it
afterwards; a rerun downloads everything again.

Steps (each reuses what the previous one wrote, and skips work already done):

    python sample_cleanup_eval.py models --work-dir W
        Download the models into W/models: Chatterbox and DeepFilterNet3 as
        pinned in models.json (in the models bucket layout), SpeechBrain's
        ECAPA speaker encoder and the DNSMOS ONNX models, all at pinned
        revisions. About 3.3 GB.

    python sample_cleanup_eval.py prepare --work-dir W
        Download the sources (checking their hashes) and build, per speaker, a
        12 s reference sample in each condition (clean; noise at 10, 5 and
        0 dB SNR; music at 5 and 0 dB) plus a held-out clean recording from
        another chapter.

    python sample_cleanup_eval.py clone --work-dir W
        Clean every sample with the worker's own ``prepare_enhancer`` and
        ``clean_sample_file`` (written as the worker writes it: 16-bit WAV),
        then clone the fixed texts from each sample twice, from the original
        and from the cleaned copy, with the worker's ``prepare_engine`` and
        the API's default settings. Both arms of a pair use the same text and
        random seed.

    python sample_cleanup_eval.py score --work-dir W
        Speaker similarity: cosine between ECAPA embeddings (SpeechBrain
        spkrec-ecapa-voxceleb, Apache-2.0) of each clone and the speaker's
        held-out recording. Quality: DNSMOS P.835 SIG/BAK/OVRL and P.808
        (Microsoft DNS Challenge ONNX models, CC BY 4.0) of each clone,
        computed as the challenge's dnsmos_local.py does. Writes scores.jsonl,
        summary.json and summary.md: per condition, the means without and with
        cleanup and the paired difference (with - without) with a 95% t
        interval over speakers (replicates are averaged per speaker first).

Runs in a virtualenv with the worker's requirements.txt, the pinned Chatterbox
wheel, DeepFilterNet (see the Dockerfile), and speechbrain==1.0.3,
onnxruntime and pyarrow for scoring.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import logging
import math
import os
import random
import sys
import time
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

APP_ROOT = Path(__file__).resolve().parents[1]
APP_SRC = APP_ROOT / "src"
logger = logging.getLogger("sample_cleanup_eval")

RATE = 16_000  # LibriSpeech's rate; the samples are written at it
SAMPLE_SECONDS = 12.0
HELDOUT_SECONDS = 20.0
GAP_SECONDS = 0.3

LIBRISPEECH = {
    "url": "https://huggingface.co/datasets/openslr/librispeech_asr/resolve/"
    "71cacbfb7e2354c4226d01e70d77d5fca3d04ba1/clean/test/0000.parquet",
    "sha256": "7113aa4c3cf963fb54697145719a7725f984c8836d1c494a554cbb9f1a017df0",
    "licence": "CC BY 4.0 (LibriSpeech, Panayotov et al. 2015; audio from LibriVox, public domain)",
}

# Wikimedia Commons originals, checked by the sha1 Commons reports for them.
COMMONS = {
    "restaurant": (
        "https://upload.wikimedia.org/wikipedia/commons/b/b5/Restaurant_ambience.ogg",
        "34e0b1f53ebe79dc106cdc89accd89fbae0a9e8c",
        "noise",
    ),
    "mall": (
        "https://upload.wikimedia.org/wikipedia/commons/d/d5/Shopping_mall_less_crowded.ogg",
        "659cc7ab1f4a11ac9cc9ef902579f77fb388f413",
        "noise",
    ),
    "babble": (
        "https://upload.wikimedia.org/wikipedia/commons/8/82/Group_discussion_3.ogg",
        "61817027525da2444b46ab46c2f078d204a9e1c6",
        "noise",
    ),
    "joplin": (
        "https://upload.wikimedia.org/wikipedia/commons/1/1b/The_Entertainer_-_Scott_Joplin.ogg",
        "3ef094a5ca004c8e4fb6190992a1d840b6f55ff9",
        "music",
    ),
    "chopin": (
        "https://upload.wikimedia.org/wikipedia/commons/5/5c/"
        "Frederic_Chopin_-_Nocturne_Eb_major_Opus_9%2C_number_2.ogg",
        "65ca5b0f5b5371f04c31773e14e3e7ac433ddcca",
        "music",
    ),
}
NOISES = ("restaurant", "mall", "babble")
MUSIC = ("joplin", "chopin")

# Condition name -> (kind, SNR in dB of speech over the added signal).
CONDITIONS: dict[str, tuple[str, float | None]] = {
    "clean": ("clean", None),
    "noise10": ("noise", 10.0),
    "noise5": ("noise", 5.0),
    "noise0": ("noise", 0.0),
    "music5": ("music", 5.0),
    "music0": ("music", 0.0),
}

# Fixed texts; replicate i uses TEXTS[i % len(TEXTS)] and seed SEED + i.
TEXTS = (
    "The museum opens at nine on weekdays, and guided tours leave from the main hall "
    "every hour until late in the afternoon.",
    "Please remember to bring a warm coat, because the evening wind near the harbour "
    "can be much colder than you expect.",
)
SEED = 175

# DNSMOS (Microsoft DNS Challenge, DNSMOS/dnsmos_local.py at 785ab12).
DNSMOS_INPUT_SECONDS = 9.01
DNSMOS_POLY = {
    "SIG": (-0.08397278, 1.22083953, 0.0052439),
    "BAK": (-0.13166888, 1.60915514, -0.39604546),
    "OVRL": (-0.06766283, 1.11546468, 0.04602535),
}


# ---------------------------------------------------------------- utilities


def _download(url: str, dest: Path, digest: str | None, algorithm: str = "sha1") -> Path:
    """Fetch ``url`` once; check ``digest`` when given (revision-pinned URLs need none)."""
    if not dest.exists():
        dest.parent.mkdir(parents=True, exist_ok=True)
        logger.info("Downloading %s", url)
        request = urllib.request.Request(url, headers={"User-Agent": "echoforge-eval/1.0"})
        tmp = dest.with_suffix(dest.suffix + ".part")
        with urllib.request.urlopen(request) as response, tmp.open("wb") as out:
            while chunk := response.read(1 << 20):
                out.write(chunk)
        tmp.rename(dest)
    if digest is None:
        return dest
    actual = hashlib.new(algorithm, dest.read_bytes()).hexdigest()
    if actual != digest:
        raise ValueError(f"{dest.name}: {algorithm} {actual}, expected {digest}")
    return dest


def _load(path: Path, rate: int = RATE) -> np.ndarray:
    import librosa

    audio, _ = librosa.load(str(path), sr=rate, mono=True)
    return np.asarray(audio, dtype=np.float32)


def _vorbis_only(path: Path) -> Path:
    """Copy of an Ogg file without its Skeleton stream, which libsndfile refuses.

    Some Commons uploads carry a Skeleton track beside the Vorbis audio; keeping
    only the pages of the Vorbis stream leaves a plain Ogg Vorbis file.
    """
    data = path.read_bytes()
    pages: dict[int, list[bytes]] = {}
    kinds: dict[int, bytes] = {}
    offset = 0
    while offset < len(data):
        if data[offset : offset + 4] != b"OggS":
            raise ValueError(f"{path.name}: not an Ogg page at byte {offset}")
        serial = int.from_bytes(data[offset + 14 : offset + 18], "little")
        count = data[offset + 26]
        body = offset + 27 + count
        end = body + sum(data[offset + 27 : body])
        kinds.setdefault(serial, data[body : body + 7])
        pages.setdefault(serial, []).append(data[offset:end])
        offset = end
    vorbis = [serial for serial, kind in kinds.items() if kind == b"\x01vorbis"]
    if len(vorbis) != 1:
        raise ValueError(f"{path.name}: expected one Vorbis stream")
    if len(kinds) == 1:
        return path
    out = path.with_name(path.stem + ".vorbis.ogg")
    out.write_bytes(b"".join(pages[vorbis[0]]))
    return out


def _decode(data: bytes, rate: int = RATE) -> np.ndarray:
    import librosa
    import soundfile as sf

    audio, source_rate = sf.read(io.BytesIO(data), dtype="float32", always_2d=False)
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    if source_rate != rate:
        audio = librosa.resample(audio, orig_sr=source_rate, target_sr=rate)
    return np.asarray(audio, dtype=np.float32)


def _rms(audio: np.ndarray) -> float:
    return float(np.sqrt(np.mean(np.square(audio, dtype=np.float64))))


def _write(path: Path, audio: np.ndarray, rate: int = RATE) -> None:
    import soundfile as sf

    path.parent.mkdir(parents=True, exist_ok=True)
    sf.write(str(path), np.clip(audio, -1.0, 1.0), rate, subtype="PCM_16")


def _join(pieces: list[np.ndarray], seconds: float) -> np.ndarray:
    gap = np.zeros(int(GAP_SECONDS * RATE), dtype=np.float32)
    out: list[np.ndarray] = []
    total = 0
    for piece in pieces:
        if total >= seconds * RATE:
            break
        if out:
            out.append(gap)
            total += gap.size
        out.append(piece)
        total += piece.size
    return np.concatenate(out)[: int(seconds * RATE)]


def _mix(speech: np.ndarray, other: np.ndarray, snr_db: float, rng: random.Random) -> np.ndarray:
    """Add ``other`` (looped, from a random offset) at ``snr_db`` below the speech."""
    reps = math.ceil((speech.size + other.size) / other.size)
    looped = np.tile(other, reps)
    start = rng.randrange(0, other.size)
    segment = looped[start : start + speech.size]
    segment = segment * (_rms(speech) / max(_rms(segment), 1e-9)) / (10 ** (snr_db / 20))
    mix = speech + segment
    peak = float(np.max(np.abs(mix)))
    return mix * (0.9 / peak) if peak > 0.9 else mix


# ------------------------------------------------------------------- models

ECAPA = (
    "https://huggingface.co/speechbrain/spkrec-ecapa-voxceleb/resolve/0f99f2d0ebe89ac095bcc5903c4dd8f72b367286",
    ("hyperparams.yaml", "embedding_model.ckpt", "mean_var_norm_emb.ckpt", "classifier.ckpt", "label_encoder.txt"),
)
DNSMOS = (
    "https://github.com/microsoft/DNS-Challenge/raw/785ab12275d5cf9341c5e946b0eee9f8825ece3b/DNSMOS/DNSMOS",
    ("sig_bak_ovr.onnx", "model_v8.onnx"),
)


def fetch_models(work: Path) -> None:
    """Chatterbox and DeepFilterNet3 as models.json pins them, plus the scoring models."""
    import zipfile

    models = work / "models"
    config = json.loads((APP_ROOT / "models.json").read_text())
    for model in config["models"]:
        if model.get("repository") == "ResembleAI/chatterbox" and not model.get("huggingface_cache"):
            base = f"https://huggingface.co/{model['repository']}/resolve/{model['revision']}"
            for filename, target in model["files"].items():
                _download(f"{base}/{filename}", models / target, None)
        elif str(model.get("url", "")).endswith("DeepFilterNet3.zip"):
            archive = _download(model["url"], work / "downloads" / "DeepFilterNet3.zip", model["sha256"], "sha256")
            with zipfile.ZipFile(archive) as zipped:
                for source, target in model["files"].items():
                    path = models / target
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(zipped.read(source))
    for (base, files), folder in ((ECAPA, "ecapa"), (DNSMOS, "dnsmos")):
        for filename in files:
            _download(f"{base}/{filename}", models / folder / filename, None)


# ------------------------------------------------------------------ prepare


@dataclass
class Utterance:
    speaker: int
    chapter: int
    uid: str
    audio_bytes: bytes


def _utterances(parquet: Path) -> list[Utterance]:
    import pyarrow.parquet as pq

    table = pq.read_table(str(parquet), columns=["id", "speaker_id", "chapter_id", "audio"])
    rows = table.to_pylist()
    return [
        Utterance(int(r["speaker_id"]), int(r["chapter_id"]), str(r["id"]), r["audio"]["bytes"])
        for r in rows
    ]


def prepare(work: Path, speakers: int) -> None:
    sources = work / "sources"
    parquet = _download(
        LIBRISPEECH["url"], sources / "librispeech-test-clean.parquet", LIBRISPEECH["sha256"], "sha256"
    )
    others = {
        name: _load(_vorbis_only(_download(url, sources / f"{name}.ogg", sha1)))
        for name, (url, sha1, _kind) in COMMONS.items()
    }
    for name, audio in others.items():
        # The recordings' DC offset and rumble would otherwise dominate the SNR.
        others[name] = _highpass(audio)

    by_speaker: dict[int, dict[int, list[Utterance]]] = {}
    for utt in _utterances(parquet):
        by_speaker.setdefault(utt.speaker, {}).setdefault(utt.chapter, []).append(utt)
    # Speakers with two chapters, in ID order: one chapter for the sample, the
    # other for the held-out recording, so they never share a session.
    eligible = sorted(s for s, chapters in by_speaker.items() if len(chapters) >= 2)
    step = max(1, len(eligible) // speakers)
    chosen = eligible[::step][:speakers]
    logger.info("Speakers: %s", chosen)

    manifest: list[dict[str, Any]] = []
    for index, speaker in enumerate(chosen):
        chapters = sorted(by_speaker[speaker], key=lambda c: -len(by_speaker[speaker][c]))
        sample_chapter, held_chapter = chapters[0], chapters[1]
        sample = _join(
            [_decode(u.audio_bytes) for u in sorted(by_speaker[speaker][sample_chapter], key=lambda u: u.uid)],
            SAMPLE_SECONDS,
        )
        held = _join(
            [_decode(u.audio_bytes) for u in sorted(by_speaker[speaker][held_chapter], key=lambda u: u.uid)],
            HELDOUT_SECONDS,
        )
        _write(work / "heldout" / f"{speaker}.wav", held)
        rng = random.Random(f"{SEED}-{speaker}")
        noise = NOISES[index % len(NOISES)]
        music = MUSIC[index % len(MUSIC)]
        for condition, (kind, snr) in CONDITIONS.items():
            if kind == "clean":
                audio, source = sample, None
            else:
                source = noise if kind == "noise" else music
                audio = _mix(sample, others[source], float(snr), rng)
            _write(work / "samples" / f"{speaker}_{condition}.wav", audio)
            manifest.append(
                {
                    "speaker": speaker,
                    "condition": condition,
                    "added": source,
                    "snr_db": snr,
                    "sample_chapter": sample_chapter,
                    "heldout_chapter": held_chapter,
                }
            )
    (work / "manifest.json").write_text(json.dumps(manifest, indent=1))
    logger.info("Wrote %d samples for %d speakers", len(manifest), len(chosen))


def _highpass(audio: np.ndarray, cutoff: float = 60.0) -> np.ndarray:
    import scipy.signal as ss

    sos = ss.butter(4, cutoff, "highpass", fs=RATE, output="sos")
    return ss.sosfiltfilt(sos, audio).astype(np.float32)


# -------------------------------------------------------------------- clone


def _settings(model_dir: Path) -> Any:
    from voice_inference.config import Settings

    return Settings(
        model_dir=model_dir,
        model_bucket=None,
        chatterbox_dir=model_dir / "chatterbox",
        max_sample_bytes=50 * 1024 * 1024,
        max_text_chars=5000,
        port=0,
    )


def clone(work: Path, model_dir: Path, replicates: int, shard: tuple[int, int] = (0, 1)) -> None:
    """Make the clones; ``shard`` (k, n) takes every n-th one from the k-th, for parallel runs."""
    import soundfile as sf

    from voice_inference import engine as engine_module
    from voice_inference.engine import CloneRequest
    from voice_inference.enhance import clean_sample_file
    from voice_inference.worker import prepare_engine, prepare_enhancer

    manifest = json.loads((work / "manifest.json").read_text())
    settings = _settings(model_dir)
    timings: dict[str, list[float]] = {"cleanup": [], "clone": []}

    # The worker cleans the sample, drops the denoiser, then loads Chatterbox.
    pending = [m for m in manifest if not (work / "cleaned" / f"{m['speaker']}_{m['condition']}.wav").exists()]
    if pending:
        denoiser = prepare_enhancer(settings, "denoise")
        for m in pending:
            name = f"{m['speaker']}_{m['condition']}"
            started = time.perf_counter()
            cleaned = clean_sample_file(work / "samples" / f"{name}.wav", denoiser)
            timings["cleanup"].append(time.perf_counter() - started)
            path = work / "cleaned" / f"{name}.wav"
            path.parent.mkdir(parents=True, exist_ok=True)
            sf.write(str(path), cleaned.audio, cleaned.sample_rate, format="WAV", subtype="PCM_16")
        del denoiser

    # English only, so the Chinese tables the worker image bakes in are not needed.
    engine_module._check_chinese_support = lambda tts: None
    engine = prepare_engine(settings)
    import torch

    jobs = []
    for m in manifest:
        name = f"{m['speaker']}_{m['condition']}"
        for replicate in range(replicates):
            for arm, folder in (("original", "samples"), ("cleaned", "cleaned")):
                out = work / "clones" / f"{name}_r{replicate}_{arm}.wav"
                jobs.append((work / folder / f"{name}.wav", replicate, out))
    # Shard over the full list, so side-by-side runs never pick the same clone.
    jobs = [job for job in jobs[shard[0] :: shard[1]] if not job[2].exists()]
    logger.info("%d clones to make", len(jobs))
    for number, (sample, replicate, out) in enumerate(jobs, 1):
        seed = SEED + replicate
        random.seed(seed)
        np.random.seed(seed)
        torch.manual_seed(seed)
        started = time.perf_counter()
        result = engine.clone(CloneRequest(sample_path=sample, text=TEXTS[replicate % len(TEXTS)]))
        elapsed = time.perf_counter() - started
        timings["clone"].append(elapsed)
        _write(out, result.audio, result.sample_rate)
        logger.info("[%d/%d] %s %.1f s", number, len(jobs), out.name, elapsed)
    with (work / "timings.jsonl").open("a") as log:
        log.write(json.dumps(timings) + "\n")


# -------------------------------------------------------------------- score


class Dnsmos:
    def __init__(self, model_dir: Path) -> None:
        import onnxruntime as ort

        options = ort.SessionOptions()
        options.intra_op_num_threads = int(os.environ["TORCH_NUM_THREADS"])
        self.primary = ort.InferenceSession(str(model_dir / "sig_bak_ovr.onnx"), options)
        self.p808 = ort.InferenceSession(str(model_dir / "model_v8.onnx"), options)

    @staticmethod
    def _melspec(audio: np.ndarray) -> np.ndarray:
        import librosa

        mel = librosa.feature.melspectrogram(y=audio, sr=RATE, n_fft=321, hop_length=160, n_mels=120)
        return ((librosa.power_to_db(mel, ref=np.max) + 40) / 40).T

    def __call__(self, audio: np.ndarray) -> dict[str, float]:
        length = int(DNSMOS_INPUT_SECONDS * RATE)
        while audio.size < length:
            audio = np.append(audio, audio)
        hops = int(np.floor(audio.size / RATE) - DNSMOS_INPUT_SECONDS) + 1
        scores: dict[str, list[float]] = {"SIG": [], "BAK": [], "OVRL": [], "P808": []}
        for hop in range(hops):
            segment = audio[int(hop * RATE) : int((hop + DNSMOS_INPUT_SECONDS) * RATE)]
            if segment.size < length:
                continue
            raw = self.primary.run(None, {"input_1": segment.astype(np.float32)[np.newaxis, :]})[0][0]
            for key, value in zip(("SIG", "BAK", "OVRL"), raw):
                scores[key].append(float(np.poly1d(DNSMOS_POLY[key])(value)))
            mel = self._melspec(segment[:-160]).astype(np.float32)[np.newaxis, :, :]
            scores["P808"].append(float(self.p808.run(None, {"input_1": mel})[0][0][0]))
        return {key: float(np.mean(values)) for key, values in scores.items()}


class Ecapa:
    def __init__(self, model_dir: Path) -> None:
        import torch
        from speechbrain.inference.speaker import EncoderClassifier

        torch.set_num_threads(int(os.environ["TORCH_NUM_THREADS"]))
        # pretrained_path points the checkpoint paths at the downloaded files,
        # so nothing is fetched from the Hub (or cached outside the work dir).
        self.model = EncoderClassifier.from_hparams(
            source=str(model_dir),
            savedir=str(model_dir),
            overrides={"pretrained_path": str(model_dir)},
            run_opts={"device": "cpu"},
        )

    def __call__(self, audio: np.ndarray) -> np.ndarray:
        import torch

        with torch.inference_mode():
            emb = self.model.encode_batch(torch.from_numpy(audio)[None, :]).reshape(-1).numpy()
        return emb / np.linalg.norm(emb)


def _t_interval(diffs: list[float]) -> tuple[float, float, float]:
    from scipy import stats

    values = np.asarray(diffs, dtype=np.float64)
    mean = float(values.mean())
    if values.size < 2:
        return mean, math.nan, math.nan
    half = float(stats.t.ppf(0.975, values.size - 1) * values.std(ddof=1) / math.sqrt(values.size))
    return mean, mean - half, mean + half


def score(work: Path, ecapa_dir: Path, dnsmos_dir: Path) -> None:
    manifest = json.loads((work / "manifest.json").read_text())
    ecapa, dnsmos = Ecapa(ecapa_dir), Dnsmos(dnsmos_dir)
    held = {m["speaker"]: ecapa(_load(work / "heldout" / f"{m['speaker']}.wav")) for m in manifest}

    rows: list[dict[str, Any]] = []
    for m in manifest:
        name = f"{m['speaker']}_{m['condition']}"
        target = held[m["speaker"]]
        inputs = {}
        for arm, folder in (("original", "samples"), ("cleaned", "cleaned")):
            audio = _load(work / folder / f"{name}.wav")
            inputs[arm] = {"similarity": float(ecapa(audio) @ target), **dnsmos(audio)}
        for path in sorted((work / "clones").glob(f"{name}_r*_*.wav")):
            replicate_tag, arm = path.stem[len(name) + 1 :].split("_")
            audio = _load(path)
            rows.append(
                {
                    **m,
                    "replicate": int(replicate_tag[1:]),
                    "arm": arm,
                    "seconds": round(audio.size / RATE, 2),
                    "similarity": float(ecapa(audio) @ target),
                    **dnsmos(audio),
                    "input": inputs[arm],
                }
            )
        logger.info("Scored %s", name)
    with (work / "scores.jsonl").open("w") as out:
        for row in rows:
            out.write(json.dumps(row) + "\n")
    summarise(work, rows)


METRICS = ("similarity", "SIG", "BAK", "OVRL", "P808")


def summarise(work: Path, rows: list[dict[str, Any]]) -> None:
    summary: dict[str, Any] = {}
    for condition in CONDITIONS:
        subset = [r for r in rows if r["condition"] == condition]
        if not subset:
            continue
        speakers = sorted({r["speaker"] for r in subset})
        entry: dict[str, Any] = {"speakers": len(speakers), "clones": len(subset)}
        for metric in METRICS:
            per_speaker: dict[str, list[float]] = {"original": [], "cleaned": []}
            for speaker in speakers:
                for arm in per_speaker:
                    values = [r[metric] for r in subset if r["speaker"] == speaker and r["arm"] == arm]
                    per_speaker[arm].append(float(np.mean(values)))
            diffs = [c - o for o, c in zip(per_speaker["original"], per_speaker["cleaned"])]
            mean, low, high = _t_interval(diffs)
            entry[metric] = {
                "original": float(np.mean(per_speaker["original"])),
                "cleaned": float(np.mean(per_speaker["cleaned"])),
                "diff": mean,
                "ci95": [low, high],
                "speakers_better": int(sum(d > 0 for d in diffs)),
            }
            # The same comparison for the reference samples themselves.
            inputs = {
                arm: [
                    float(np.mean([r["input"][metric] for r in subset if r["speaker"] == s and r["arm"] == arm]))
                    for s in speakers
                ]
                for arm in ("original", "cleaned")
            }
            entry[metric]["input_original"] = float(np.mean(inputs["original"]))
            entry[metric]["input_cleaned"] = float(np.mean(inputs["cleaned"]))
        summary[condition] = entry
    (work / "summary.json").write_text(json.dumps(summary, indent=1))

    lines = [
        "| Condition | Metric | Without cleanup | With cleanup | Difference (95% CI) | Speakers better |",
        "| --- | --- | ---: | ---: | ---: | ---: |",
    ]
    for condition, entry in summary.items():
        for metric in METRICS:
            e = entry[metric]
            digits = 3 if metric == "similarity" else 2
            lines.append(
                f"| {condition} | {metric} | {e['original']:.{digits}f} | {e['cleaned']:.{digits}f} | "
                f"{e['diff']:+.{digits}f} ({e['ci95'][0]:+.{digits}f} to {e['ci95'][1]:+.{digits}f}) | "
                f"{e['speakers_better']}/{entry['speakers']} |"
            )
    lines += ["", "Reference samples themselves (not clones):", ""]
    lines += ["| Condition | Metric | Original sample | Cleaned sample |", "| --- | --- | ---: | ---: |"]
    for condition, entry in summary.items():
        for metric in METRICS:
            e = entry[metric]
            lines.append(f"| {condition} | {metric} | {e['input_original']:.3f} | {e['input_cleaned']:.3f} |")
    (work / "summary.md").write_text("\n".join(lines) + "\n")
    print("\n".join(lines))


# --------------------------------------------------------------------- main


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="step", required=True)
    steps = {name: sub.add_parser(name) for name in ("models", "prepare", "clone", "score", "summarise")}
    for step in steps.values():
        step.add_argument("--work-dir", type=Path, required=True)
    steps["prepare"].add_argument("--speakers", type=int, default=8)
    steps["clone"].add_argument("--replicates", type=int, default=2)
    steps["clone"].add_argument(
        "--threads",
        type=int,
        default=4,
        help="PyTorch threads (TORCH_NUM_THREADS); 4 as on the AWS CPU task. More can be far slower",
    )
    steps["clone"].add_argument(
        "--shard",
        default="0/1",
        help="k/n: make only every n-th clone from the k-th, to run n processes side by side",
    )
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    os.environ["TORCH_NUM_THREADS"] = str(getattr(args, "threads", 4))
    # Keep every cache the libraries fill (Chatterbox's pkuseg segmenter model,
    # Hugging Face, torch, matplotlib) inside the work directory too.
    cache = (args.work_dir / "cache").resolve()
    for name, sub_dir in (
        ("PKUSEG_HOME", "pkuseg"),
        ("HF_HOME", "huggingface"),
        ("TORCH_HOME", "torch"),
        ("XDG_CACHE_HOME", "xdg"),
        ("MPLCONFIGDIR", "matplotlib"),
    ):
        os.environ[name] = str(cache / sub_dir)
    sys.path.insert(0, str(APP_SRC))
    models = args.work_dir / "models"

    if args.step == "models":
        fetch_models(args.work_dir)
    elif args.step == "prepare":
        prepare(args.work_dir, args.speakers)
    elif args.step == "clone":
        k, n = (int(part) for part in args.shard.split("/"))
        clone(args.work_dir, models, args.replicates, (k, n))
    elif args.step == "score":
        score(args.work_dir, models / "ecapa", models / "dnsmos")
    else:
        rows = [json.loads(line) for line in (args.work_dir / "scores.jsonl").read_text().splitlines()]
        summarise(args.work_dir, rows)


if __name__ == "__main__":
    main()
