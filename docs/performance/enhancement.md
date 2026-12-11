# Voice enhancement

How the `denoise` (DeepFilterNet3), `strong_denoise` (MossFormer2_SE_48K, #168), `remove_music` (Mel-Band RoFormer, #169), and `restore` (Resemble Enhance, #170) modes perform, and where their estimates and limits come from.

## Setup

- **CPU task:** the deployed Fargate task (`echoforge-voice-inference`, release v0.1.0-alpha.39 image): Graviton (ARM64), 4 vCPU, 16 GiB, `TORCH_NUM_THREADS=4`, us-west-2. Fargate placed 10 of the 12 benchmark tasks on Graviton3 (Neoverse-V1) hosts and 2 on Graviton2 (Neoverse-N1); both are shown, because a job cannot choose.
- **GPU task:** the deployed GPU task definition (`echoforge-voice-inference-gpu`) on a `g4dn.xlarge` (NVIDIA T4) from the cluster's GPU capacity provider, `TORCH_NUM_THREADS=2`. The GPU image does not include DeepFilterNet (enhancement is CPU only), so the benchmark task installed the pinned DeepFilterLib 0.5.6 and `deepfilternet` 0.5.6 wheels into that one container before measuring.
- **Code:** one-off `aws ecs run-task` calls with a command override; the images, roles, network and task definitions were the deployed ones. Each task copied `deepfilternet/` from the models bucket with the worker's own `sync_models`, then ran every recording in a fresh process, as one job: `create_denoiser(...).load()`, download from S3, `enhance_file` with the worker's chunking (30 s chunks, 3 s warm-up, 0.5 s crossfade) and a 48 kHz result, `wav_bytes`, upload to S3.
- **Recordings:** the same freely licensed recordings as the local run in #162, kept out of the repository. Speech is a LibriVox reading of _The Adventures of Sherlock Holmes_ (public domain); noise is public-domain ambience from Wikimedia Commons ("Restaurant ambience", "Shopping mall less crowded", "Group discussion 3"), mixed in at a fixed SNR. The 30-second, 2-minute and 10-minute recordings are 16-bit WAV; the 10-minute one is also an MP3, and the 45-, 60- and 120-minute ones are MP3 only (19 to 32 MB), since WAV that long is over the 50 MB upload limit. The 60- and 120-minute ones repeat the reading.
- **Measured:** wall time of `enhance_file` (decode, resample, denoise, resample; model load apart), its real-time factor (RTF, processing seconds per second of audio), the process's peak resident memory (`VmHWM`), the time of every other step of a job, and SI-SDR against the clean speech for the WAV recordings as a quality check.

## Results

The first recording in each task ran in a fresh container, as every real job does; later ones ran in the same container, in new processes. The first model call in a fresh container takes 12 to 17 seconds longer than later ones, on the T4 as well (most likely the libraries being read from a cold disk; [#175](/performance/sample-cleanup#time) found it is the first resample importing librosa, not the model itself), so first runs are shown apart. That extra time is part of the fixed cost below, not of the rate.

**Fargate Graviton, 4 vCPU**

| Recording           | Host      | Run        |          Time |         RTF |  Peak memory | SI-SDR noisy → enhanced |
| ------------------- | --------- | ---------- | ------------: | ----------: | -----------: | ----------------------: |
| Restaurant, 30 s    | Graviton3 | first (×2) |   15.0-16.5 s |   0.50-0.55 | 0.82-0.93 GB |           5.0 → 10.5 dB |
| Restaurant, 30 s    | Graviton3 | later (×4) |     2.6-3.0 s |  0.086-0.10 | 0.81-0.84 GB |           5.0 → 10.5 dB |
| Babble, 2 min       | Graviton3 | later (×2) |     4.9-5.0 s |       0.041 |      0.88 GB |            0.0 → 7.6 dB |
| Mall, 10 min, MP3   | Graviton3 | first (×6) |   40.2-41.7 s | 0.067-0.069 | 1.32-1.35 GB |                       - |
| Mall, 10 min, MP3   | Graviton3 | later (×2) |   26.9-27.5 s | 0.045-0.046 | 1.23-1.25 GB |                       - |
| Mall, 10 min, WAV   | Graviton3 | later (×2) |        27.3 s |       0.045 | 1.20-1.22 GB |          10.0 → 15.0 dB |
| Mall, 10 min, MP3   | Graviton2 | first      |        54.4 s |       0.091 |      1.34 GB |                       - |
| Restaurant, 45 min  | Graviton2 | first      |       188.2 s |       0.069 |      2.09 GB |                       - |
| Restaurant, 45 min  | Graviton2 | later      |       171.3 s |       0.063 |      2.01 GB |                       - |
| Restaurant, 60 min  | Graviton3 | first      |       167.9 s |       0.047 |      2.48 GB |                       - |
| Restaurant, 60 min  | Graviton3 | later (×6) | 155.4-161.4 s | 0.043-0.045 |      2.38 GB |                       - |
| Restaurant, 60 min  | Graviton2 | later      |       224.4 s |       0.062 |      2.38 GB |                       - |
| Restaurant, 120 min | Graviton3 | first      |       318.3 s |       0.044 |      4.41 GB |                       - |

**g4dn.xlarge, T4** (one task, recordings in this order)

| Recording          | Run   |   Time |   RTF | Peak memory | GPU memory |
| ------------------ | ----- | -----: | ----: | ----------: | ---------: |
| Restaurant, 30 s   | first | 17.8 s |  0.59 |     1.22 GB |     351 MB |
| Babble, 2 min      | later |  1.2 s | 0.010 |     0.99 GB |     386 MB |
| Mall, 10 min, MP3  | later |  8.0 s | 0.013 |     1.37 GB |     386 MB |
| Mall, 10 min, WAV  | later |  7.7 s | 0.013 |     1.36 GB |     386 MB |
| Restaurant, 45 min | later | 28.8 s | 0.011 |     2.27 GB |     386 MB |
| Restaurant, 60 min | later | 37.1 s | 0.010 |     2.74 GB |     386 MB |

SI-SDR on the T4 matched the CPU to 0.1 dB.

**Fixed cost per job** (Fargate, 12 tasks)

| Step                                         | Time                                                                    |
| -------------------------------------------- | ----------------------------------------------------------------------- |
| `RunTask` until the container runs           | 44-58 s (image pull 17-27 s of it)                                      |
| Copying `deepfilternet/` (4 files, 8 MB)     | 0.35-0.61 s                                                             |
| Loading the model                            | 1.25-1.7 s                                                              |
| Downloading the recording                    | 0.3-1.6 s                                                               |
| First model call in a fresh container, extra | 12-15 s on Graviton3, about 17 s on Graviton2                           |
| Encoding and uploading the 48 kHz WAV result | grows with length: 0.2 s for 2 min, 4.6 s for 60 min, 8.9 s for 120 min |

The slowest job measured spent about 80 seconds on the fixed steps (a Graviton2 task that took 58 s to start).

**Chunk length** (Graviton3, 10-minute MP3, 3 s warm-up, one run each)

| Chunk |   Time |   RTF | Peak memory |
| ----: | -----: | ----: | ----------: |
|  15 s | 29.9 s | 0.050 |     0.99 GB |
|  30 s | 26.9 s | 0.045 |     1.25 GB |
|  60 s | 25.5 s | 0.043 |     1.77 GB |
| 120 s | 26.6 s | 0.044 |     2.18 GB |

**What the numbers say**

- On Graviton3, DeepFilterNet3 runs at about 22 times real time (RTF 0.043-0.046); on Graviton2, about 16 times (0.062-0.063). That is 2 to 4 times slower than the laptop CPU of the local run. An hour of audio takes 2½ to 4 minutes.
- Decoding MP3 costs nothing measurable: the 10-minute MP3 and WAV took the same time.
- Memory grows only with the recording itself: 2.4 GB for an hour, 4.4 GB for two, against the task's 16 GiB. The model and one chunk take about 0.8 GB of it.
- Longer chunks are no faster within run-to-run variation and cost memory; shorter ones are slower. The worker's 30-second chunks, 3-second warm-up and 0.5-second crossfade stay.
- Every job pays about a minute before denoising starts, mostly Fargate starting the task.

## Defaults

| Setting                                    | Default | Why                                                                                                                                             |
| ------------------------------------------ | ------: | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `VOICE_ENHANCE_STARTUP_SECONDS`            |    `90` | The fixed steps above took at most about 80 s; 10 s more for a slower task start                                                                |
| `VOICE_ENHANCE_DENOISE_SECONDS_PER_SECOND` | `0.075` | The slower host's rate, 0.063, plus encoding and uploading (about 0.002) is 0.065; 15% headroom on top. On Graviton3 jobs finish well inside it |
| `VOICE_ENHANCE_MAX_PROCESSING_SECONDS`     |   `270` | The longest recording is this divided by the rate: one hour, as before. That needs 2.5 GB, well inside the 16 GiB task                          |

With these defaults an hour of audio is estimated at 360 s; the slowest measured hour-long job (Graviton2) would have taken about 310 s and a Graviton3 one about 230 s. A 10-minute recording is estimated at 135 s against 90 to 115 s measured.

Two hours fit as well (4.4 GB, about 5½ minutes on Graviton3), so a deployment that expects recordings that long can set `VOICE_ENHANCE_MAX_PROCESSING_SECONDS` to `540`. The default stays at an hour because of the 50 MB upload limit, under which two hours of speech fits only as a low-bitrate MP3, and because the web app tells users that it enhances recordings of up to an hour.

The [configuration reference](/api/configuration#voice-enhancement) lists them all, with the credit rate.

## CPU or GPU

`denoise` (DeepFilterNet3) stays on the CPU task. The T4 is about four times faster than Graviton3 (RTF 0.010-0.013), but:

- A cold GPU start took 261 s from `RunTask` until the container ran (159 s for the instance to launch and join the cluster, 92 s to pull the image), and the scale-in tail keeps the instance running for at least another 15 minutes. The CPU task finishes an hour of audio, start-up included, in 230 to 310 s.
- A GPU that is already warm would save 2 to 3 minutes on an hour of audio, and seconds on anything short. Using it would mean adding DeepFilterNet to the GPU image and taking the slot from a clone, which gains far more from it.

## Remove background music {#remove-music}

`remove_music` (#169) runs Kimberley Jensen's Mel-Band RoFormer vocal model, a 228-million-parameter transformer, where `denoise` runs the 8 MB DeepFilterNet3. It is about 90 times slower on the CPU task.

### Setup

- **Same tasks as above:** the deployed CPU task definition (`echoforge-voice-inference:23`, Graviton, 4 vCPU, 16 GiB, `TORCH_NUM_THREADS=4`) and the deployed GPU task definition (`echoforge-voice-inference-gpu:16`) on a `g4dn.xlarge` (T4, `TORCH_NUM_THREADS=2`), with one-off `aws ecs run-task` calls and a command override. Neither deployed image has this change yet, so each task unpacked this branch's `voice_inference` package and the two pure-Python wheels it adds (`rotary-embedding-torch` 0.9.2, `beartype` 0.23.1) into `/tmp` first.
- **Per recording, as the worker does it:** copy `melbandroformer/MelBandRoformer.ckpt` (913 MB) from S3, then in a fresh process `create_denoiser(..., mode="remove_music").load()`, download the recording, `enhance_file` with the worker's chunking and a 48 kHz result, `wav_bytes`, and upload.
- **Recordings:** the LibriVox reading used above, with its DC offset filtered out, mixed with public-domain piano from Wikimedia Commons (recordings of Scott Joplin's "The Entertainer" and Chopin's Nocturne Op. 9 No. 2, both marked public domain there) and looped to length: 30 s at 0 dB speech-to-music, 2 min and 10 min at +5 dB. All 44.1 kHz WAV, kept out of the repository.
- **Local:** the same code on a laptop (Intel Core Ultra 5 225H in WSL, PyTorch 2.6.0 CPU), 4 and 8 threads.

### Results

| Where                     | Recording | Run   |          Time |       RTF |  Peak memory | SI-SDR mix → voice |
| ------------------------- | --------- | ----- | ------------: | --------: | -----------: | -----------------: |
| Fargate Graviton3, 4 vCPU | 30 s      | first | 140.2-143.8 s | 4.67-4.79 | 2.30-2.33 GB |     -0.1 → 13.1 dB |
| Fargate Graviton3, 4 vCPU | 30 s      | later |       132.0 s |      4.40 |      2.41 GB |     -0.1 → 13.1 dB |
| Fargate Graviton3, 4 vCPU | 2 min     | later | 508.0-511.6 s | 4.23-4.26 | 2.37-2.39 GB |      5.0 → 14.0 dB |
| g4dn.xlarge, T4           | 30 s      | first |        19.3 s |      0.64 |      2.48 GB |     -0.1 → 13.1 dB |
| g4dn.xlarge, T4           | 30 s      | later |         3.5 s |     0.116 |      2.48 GB |     -0.1 → 13.1 dB |
| g4dn.xlarge, T4           | 2 min     | later |        10.6 s |     0.088 |      2.48 GB |      5.0 → 14.0 dB |
| g4dn.xlarge, T4           | 10 min    | later |        48.5 s |     0.081 |      2.48 GB |      5.0 → 15.1 dB |
| Laptop, 4 threads         | 2 min     | -     |       350.3 s |      2.92 |      2.34 GB |      5.0 → 14.0 dB |
| Laptop, 4 threads         | 10 min    | -     |      1789.4 s |      2.98 |      2.53 GB |      5.0 → 15.1 dB |

Both Fargate tasks landed on Graviton3 (CPU part `0xd40`, Neoverse-V1); Graviton2 was not measured. The T4 used 1.7 GB of GPU memory (half precision, as upstream runs it). Other fixed steps: copying the checkpoint from S3 took 2.4-2.9 s, loading it 4.0-4.6 s on Fargate and about 6 s on the T4 instance, and the task started 45-48 s after `RunTask` on Fargate. A cold GPU start took 249 s.

**Segmenting** (laptop, 8 threads, the two 30-second recordings)

| Segments start every                 |        Time |       RTF |       SI-SDR |
| ------------------------------------ | ----------: | --------: | -----------: |
| 4 s (upstream's `num_overlap: 2`)    | 83.6-84.5 s | 2.79-2.82 | 12.4-12.7 dB |
| 7.2 s (only the 0.8 s fades overlap) | 64.3-65.1 s | 2.14-2.17 | 13.1-13.7 dB |

**What the numbers say**

- On the CPU task the model is more than four times slower than real time: two minutes of recording take eight and a half minutes. Graviton2, which Fargate sometimes uses, is likely slower still (it was 1.4 times slower with DeepFilterNet3).
- The T4 is about 50 times faster (RTF 0.08-0.09): ten minutes in under a minute.
- Memory stays flat: about 2.2 GB once the model is loaded, 2.3-2.5 GB however long the recording is, because `enhance.py` still cuts it into 30-second chunks and the model only ever sees one 8-second segment of one chunk.
- Starting a segment where the previous one's fade-out begins, instead of every half segment as upstream does, runs the model on 1.1 times the audio instead of twice, is 23% faster, and scored 0.4 to 1 dB better here. The worker uses it.
- Half precision on the T4 gave the same SI-SDR as the CPU to 0.1 dB.

### Defaults

| Setting                                             | Default | Why                                                                                                       |
| --------------------------------------------------- | ------: | --------------------------------------------------------------------------------------------------------- |
| `VOICE_ENHANCE_REMOVE_MUSIC_SECONDS_PER_SECOND`     |     `7` | Graviton3's 4.23-4.26, times 1.4 for an unmeasured Graviton2 host, plus 15%, rounded up                   |
| `VOICE_ENHANCE_REMOVE_MUSIC_MAX_PROCESSING_SECONDS` |  `2100` | Replaces the shared 270 s for this mode, which would allow 38 s of recording. 2,100 s allows five minutes |
| `VOICE_ENHANCE_REMOVE_MUSIC_CREDIT_RATE`            |     `1` | A minute of recording costs a minute of credits, four times `denoise`, for about 90 times the compute     |
| `VOICE_ENHANCE_STARTUP_SECONDS` (shared)            |    `90` | Unchanged: the larger checkpoint adds about 6 s to copy and load, still inside the 10 s of headroom       |

A five-minute recording is estimated at 2,190 s (36½ minutes); on Graviton3 it would take about 23 minutes.

### CPU or GPU

`remove_music` can run on the GPU since [#186](#gpu-routing), which pays for itself here: a cold start (about 4 minutes) plus RTF 0.09 beats the CPU task on anything longer than about a minute, and a warm T4 does five minutes of audio in under 30 seconds. The GPU image already has everything the mode needs (unlike DeepFilterNet3). On the GPU it accepts up to two hours; the five-minute limit applies to the CPU task only.
## Strong denoise (`strong_denoise`, MossFormer2_SE_48K, #168)

`strong_denoise` uses MossFormer2_SE_48K (Apache-2.0 code/weights, ClearerVoice-Studio / alibabasglab) for heavier/non-stationary noise. The model runs at 48 kHz and is chunked in 19 s steps with a 1 s crossfade (kept <=20 s per chunk, matching the model's >20 s 4 s/3 s stride decoding) so memory stays bounded on long recordings.

**Local smoke test, not a target-hardware benchmark.** With the real pinned checkpoint on a WSL CPU (PyTorch 2.6.0, four threads), a 30 s synthetic tone-plus-noise sample took 10.208 s to process (RTF 0.3403); load took 2.524 s and peak RSS was 653.2 MiB. This verifies checkpoint compatibility and the inference path but is not representative audio or deployed Fargate performance.

Defaults stay conservative pending a target-hardware benchmark: `VOICE_ENHANCE_STRONG_DENOISE_SECONDS_PER_SECOND=1.2` and `VOICE_ENHANCE_STRONG_DENOISE_CREDIT_RATE=1.0`. The separate `VOICE_ENHANCE_STRONG_DENOISE_MAX_PROCESSING_SECONDS=600` cap allows 500 s (8 min 20 s) of input at the default rate. It keeps this heavy mode separate from the shared 270 s cap while permitting several minutes of audio. Benchmark representative recordings on the deployed Fargate Graviton task before increasing the CPU cap or changing the estimate/credit rate. On the T4 it runs at RTF 0.021 ([GPU routing](#gpu-routing)), so with GPU routing on, longer recordings go to the GPU.

## Restore (`restore`, Resemble Enhance, #170)

`restore` runs Resemble Enhance's 44.1 kHz denoiser plus diffusion enhancer. Unlike `denoise`, `strong_denoise` and `remove_music`, it regenerates speech detail instead of only filtering the input. The vendored model code is MIT at Resemble Enhance commit `8e978149`; the pinned MIT checkpoint is from Hugging Face revision `4e3510ce`. The training data is not disclosed (owner-accepted per #170).

The worker applies the existing overlap-add in 29 s steps with a 1 s crossfade; each call to the upstream model is therefore at most 30 s. This avoids upstream `inference()` retaining all output chunks until the whole file has been processed and keeps working memory bounded for long recordings.

**Local smoke measurement (not a target benchmark).** On WSL CPU, PyTorch 2.6.0 with four threads processed 30 s of synthetic speech-like harmonics plus noise in 288.361 s (RTF 9.612); model load was 38.598 s and peak RSS was 9,343 MiB. The output was finite and had the expected length/rate. This verifies the pinned checkpoint and inference path, but the synthetic input and Intel WSL host do not represent deployed Graviton or T4 performance.

The initial CPU estimate is `VOICE_ENHANCE_RESTORE_SECONDS_PER_SECOND=16`: the local smoke RTF times 1.45, the slowdown Graviton showed against a local CPU for `remove_music`, plus about 15%, with `VOICE_ENHANCE_RESTORE_CREDIT_RATE=1` and a per-mode `VOICE_ENHANCE_RESTORE_MAX_PROCESSING_SECONDS=2400` cap (150 s, 2.5 minutes, of input). A Fargate measurement is still outstanding. On the T4 it runs at RTF 0.29 ([GPU routing](#gpu-routing)), about 50 times faster than the CPU estimate, so with GPU routing on, all but the shortest recordings go to the GPU.

## GPU routing (#186) {#gpu-routing}

With `voice_gpu_enabled = true`, heavy modes (strong_denoise, remove_music, restore)
route to the g4dn.xlarge T4 when the CPU estimate exceeds the configured threshold
or a warm GPU has a free slot, as clone jobs do, and also when the recording is
longer than the mode's CPU limit (#204). Denoise never routes to the GPU:
a cold GPU start (~250 s) is longer than an hour of denoise on CPU. GPU-routed
jobs use their own seconds-per-second and startup estimates (including the cold
start) and their own (larger) processing caps, so longer recordings are accepted
on the GPU. Credit rates are unchanged.

A GPU job whose recording also fits the CPU limit falls back to the CPU task, as a clone does, when the GPU slots are full or the GPU cannot start a task within the scale-up timeout. A longer one has nowhere else to go: it waits in the queue for a GPU slot, and if the GPU cannot start its task in time the sweep fails it and refunds its credits.

### T4 measurements

- **Task:** the deployed GPU task definition (`echoforge-voice-inference-gpu:20`) on a `g4dn.xlarge` (Tesla T4, PyTorch 2.6.0, CUDA 12.6, `TORCH_NUM_THREADS=2`), one `aws ecs run-task` with a command override that unpacked this branch's `voice_inference` package into `/tmp`. Each mode copied its model directory from the models bucket with the worker's `sync_models`, ran `create_denoiser(...).load()`, then `enhance_file` with the worker's chunking and a 48 kHz result on each recording, in one process.
- **Recordings:** the LibriVox reading used above, with low-level Gaussian noise added, at 30 s, 2 min and 10 min (44.1 kHz WAV). The "first" row is the first call after loading.

| Mode             | Recording | Run   | Processing |   RTF | GPU memory (peak reserved) |
| ---------------- | --------- | ----- | ---------: | ----: | -------------------------: |
| `strong_denoise` | 30 s      | first |      2.1 s | 0.071 |                   0.39 GiB |
| `strong_denoise` | 30 s      | later |      0.6 s | 0.021 |                   0.39 GiB |
| `strong_denoise` | 2 min     | later |      2.6 s | 0.022 |                   0.39 GiB |
| `strong_denoise` | 10 min    | later |     12.8 s | 0.021 |                   0.39 GiB |
| `restore`        | 30 s      | first |      8.9 s | 0.297 |                  11.95 GiB |
| `restore`        | 30 s      | later |      8.4 s | 0.278 |                  11.95 GiB |
| `restore`        | 2 min     | later |     35.0 s | 0.292 |                  11.95 GiB |
| `restore`        | 10 min    | later |    175.5 s | 0.293 |                  11.95 GiB |

Copying the models took 1.2 s (`mossformer2_se`) and 3.2 s (`resemble_enhance`); loading them took 1.4 s and 4.5 s. The task started 248 s after `RunTask` on a cold GPU group, inside the 280 s startup allowance. Memory does not grow with the recording, because `enhance.py` still processes 30-second chunks, but `restore` reserves about 12 of the T4's 15 GiB, so the GPU task can run only one restore at a time.

The defaults are the measured rates plus about 15%, with `remove_music` from [the #169 run above](#remove-music): `0.025` for `strong_denoise`, `0.12` for `remove_music` and `0.34` for `restore`. Each mode's GPU cap allows two hours of recording at its rate (180, 864 and 2,450 s). In practice the 50 MB upload limit allows somewhat less. An hour of `restore` is estimated at 280 + 1,224 s, about 25 minutes, against about 18 measured.

## Reproducing

The benchmark script, the launcher and the recordings are not in the repository. Upload the recordings and a script that calls the worker's own functions (as in Setup) under a test prefix of the samples bucket, which the task role can read; start it with `aws ecs run-task` on the deployed task definition and a command override that downloads and runs the script; and read the results from the task's log stream. Results uploaded under `voice_results/` must be deleted afterwards, as must the test objects and log streams.
