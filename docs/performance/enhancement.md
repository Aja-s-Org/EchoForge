# Voice enhancement

How fast DeepFilterNet3 cleans up a recording, how much memory it needs, and where the enhancement defaults come from (#162).

::: warning Local measurements
Everything on this page was measured on a laptop CPU, not on AWS. The defaults leave a wide margin for that. [#167](https://github.com/Aja-s-Org/EchoForge/issues/167) measures the Fargate Graviton task and the g4dn T4, and its numbers will replace these.
:::

## Setup

- **Machine:** Intel Core Ultra 5 225H (14 cores), WSL 2, Python 3.12, PyTorch 2.6.0 (CPU build), `deepfilternet` 0.5.6 with DeepFilterLib 0.5.6 built from source, the pinned `DeepFilterNet3.zip` from `models.json`.
- **Code:** `enhance_audio` in `apps/voice-inference/src/voice_inference/enhance.py`, exactly as the worker runs it: mono, resampled to 48 kHz, cut into chunks, denoised, joined with a crossfade. One recording at a time, a fresh process for each run.
- **Recordings:** freely licensed and kept out of the repository. Speech is a LibriVox reading of _The Adventures of Sherlock Holmes_ (public domain, DC offset removed). Noise is public-domain ambience from Wikimedia Commons ("Restaurant ambience", "Shopping mall less crowded", "Group discussion 3"), mixed in at a fixed SNR.
- **Measured:** wall time of `enhance_audio` (decoded audio in, result out; model load apart), its real-time factor (RTF, processing seconds per second of audio), the process's peak resident memory, and SI-SDR against the clean speech as a rough quality check.

## Results

Chunking is `chunk / warm-up`: seconds of new audio per chunk, and how much earlier each chunk after the first starts so the model settles. Every chunked run crossfades over 0.5 s.

| Recording                 | Threads | Chunking | Time   | RTF   | Peak memory | SI-SDR noisy → enhanced |
| ------------------------- | ------: | -------- | -----: | ----: | ----------: | ----------------------: |
| Restaurant, 30 s, 5 dB    |       4 | 30 / 3   |  1.9 s | 0.063 |      785 MB |        5.0 → 10.5 dB    |
| Babble, 2 min, 0 dB       |       4 | none     |  2.4 s | 0.020 |    1,408 MB |        0.0 → 7.6 dB     |
| Babble, 2 min, 0 dB       |       4 | 30 / 1   |  2.3 s | 0.019 |      760 MB |        0.0 → 7.6 dB     |
| Babble, 2 min, 0 dB       |       4 | 30 / 3   |  2.0 s | 0.016 |      746 MB |        0.0 → 7.6 dB     |
| Babble, 2 min, 0 dB       |       4 | 30 / 5   |  2.1 s | 0.018 |      753 MB |        0.0 → 7.6 dB     |
| Babble, 2 min, 0 dB       |       4 | 60 / 3   |  2.4 s | 0.020 |      951 MB |        0.0 → 7.6 dB     |
| Mall, 10 min, 10 dB       |       4 | none     | 13.9 s | 0.023 |    5,722 MB |       10.0 → 15.1 dB    |
| Mall, 10 min, 10 dB       |       4 | 30 / 3   | 12.7 s | 0.021 |    1,206 MB |       10.0 → 15.1 dB    |
| Mall, 10 min, 10 dB       |       1 | 30 / 3   | 20.4 s | 0.034 |    1,238 MB |       10.0 → 15.1 dB    |
| Restaurant, 45 min, 5 dB  |       4 | 30 / 3   | 43.9 s | 0.016 |    2,371 MB |        5.0 → 11.3 dB    |
| Restaurant, 45 min, 5 dB  |       2 | 30 / 3   | 54.6 s | 0.020 |    2,381 MB |        5.0 → 11.3 dB    |
| Restaurant, 45 min, 5 dB  |       1 | 30 / 3   | 84.0 s | 0.031 |    2,362 MB |        5.0 → 11.3 dB    |

Loading the model took 0.1 to 0.4 seconds, and the process held 238 MB once it was loaded. The 30-second recording's RTF includes PyTorch's first-call warm-up.

**What the numbers say**

- DeepFilterNet3 runs at 30 to 60 times real time on 4 threads, and still about 30 times on one. An hour of audio takes about a minute.
- Without chunking, memory grows with the recording: 5.7 GB for 10 minutes. With 30-second chunks it stays at about 0.75 GB plus what holding the recording takes. The 45-minute run's 2.4 GB is the recording and the result as 48 kHz float32 arrays and the resampler's buffers, not the model.
- Chunking costs no measurable quality once each chunk starts 3 seconds early: SI-SDR is within 0.1 dB of the unchunked run. A 1-second warm-up is slightly worse. The worker uses 30-second chunks, a 3-second warm-up and a 0.5-second crossfade.

## Defaults

| Setting                                    | Default | Why                                                                                                                                       |
| ------------------------------------------ | ------: | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `VOICE_ENHANCE_STARTUP_SECONDS`            |    `75` | Task start, copying the 8 MB model, loading it, uploading the result. A guess below the clone's measured 110 s, which copies 3 GB          |
| `VOICE_ENHANCE_DENOISE_SECONDS_PER_SECOND` |   `0.1` | About three times the slowest local rate (one thread) and six times the 4-thread rate, for Graviton cores and a busy host                 |
| `VOICE_ENHANCE_MAX_PROCESSING_SECONDS`     |   `360` | The longest recording is this divided by the rate: one hour. That needs about 3 GB, well inside the 16 GiB task                          |

The [configuration reference](/api/configuration#voice-enhancement) lists them all, with the credit rate.

At these rates the GPU task never pays back: its start-up (`VOICE_GPU_STARTUP_SECONDS`, 600 s by default) is longer than the CPU task needs for an hour of audio. Enhancement always runs on the CPU task; [#167](https://github.com/Aja-s-Org/EchoForge/issues/167) measures the T4 to confirm it.

## Reproducing

The scripts are not in the repository. In a Python 3.12 virtualenv with `torch==2.6.0` and `torchaudio==2.6.0` from the PyTorch CPU index, DeepFilterLib 0.5.6 (built with `pip wheel deepfilterlib==0.5.6` and Rust 1.83), `deepfilternet==0.5.6 --no-deps`, `loguru`, `appdirs`, `requests`, `soundfile`, `librosa` and `psutil`, call `enhance_audio` with `DeepFilterNetDenoiser` on a model directory unpacked from the pinned zip, and record the time and `psutil.Process().memory_info().rss` from a sampling thread.
