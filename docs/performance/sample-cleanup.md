# Clone sample cleanup

The optional clone cleanup (#163) reuses the DeepFilterNet3 path from
[standalone enhancement](/performance/enhancement). It is deliberately
denoise-only: music separation is deferred until a suitable separator and its
licensing and identity-preservation effects have been evaluated.

## What the worker does

When `sampleCleanup` is `denoise`, the CPU worker applies the same
`clean_sample_file` function in `apps/voice-inference/src/voice_inference/enhance.py`:

1. Read and mix down at most the first ten seconds of the original sample.
2. Denoise at DeepFilterNet3's 48 kHz rate.
3. Trim quiet leading and trailing sections and normalise RMS loudness to
   -20 dBFS, capped at -1 dBFS peak.
4. Write a temporary 16-bit WAV for Chatterbox conditioning. The uploaded
   original is not modified and the temporary file is discarded with the task.

Split clone tasks prepare their own local copy. Cleanup stays on CPU, and a
cleanup clone is not routed to the GPU.

## Credit estimate

The selected rate is **0.25 credit seconds per processed sample second**. Only
the first ten seconds count; the quote is rounded up to a whole second and is
at least one credit second when enabled. The quote is reserved with the clone,
then settlement adds the actual denoised duration fee, capped at the quote.
Failure refunds the clone and cleanup reservations.

## Time

What cleanup adds to a clone job on the AWS CPU task, measured in #175.

### Setup

- **Task:** the deployed Fargate task definition (`echoforge-voice-inference`, release v0.1.0-alpha.39 image, whose worker code is the same as v0.1.0-alpha.40's): Graviton (ARM64), 4 vCPU, 16 GiB, `TORCH_NUM_THREADS=4`, us-west-2. One-off `aws ecs run-task` calls with a command override; the image, roles, network and task definition were the deployed ones. Fargate placed 17 of the 20 tasks on Graviton3 (Neoverse-V1, CPU part `0xd40` in `/proc/cpuinfo`) and 3 on Graviton2 (Neoverse-N1, `0xd0c`).
- **Order and process state:** each task ran one fresh process in a fresh container, as every clone job does, and called the worker's own functions in `worker.py`'s order:
  - **Cleanup clone (10 tasks):** import `voice_inference.worker`, download the sample, `prepare_enhancer` (copies `deepfilternet/`, loads DeepFilterNet3), `clean_sample_file`, write the 16-bit WAV, drop the denoiser, then `prepare_engine` (copies the rest of the models, loads Chatterbox) and clone a 69-character sentence from the cleaned sample.
  - **Plain clone (10 tasks):** the same without the cleanup steps, cloning from the original sample.
  - Afterwards, in the same process (not part of the job): warm cleanup runs of every sample, to separate the denoising rate from one-off costs.
- **Samples:** cut from the noisy recording of [Voice enhancement](/performance/enhancement) (a LibriVox reading of _The Adventures of Sherlock Holmes_, public domain, with Wikimedia Commons public-domain restaurant ambience at 5 dB SNR), 44.1 kHz mono WAV: 4 s, 10 s and 25 s, and the 10 s one as MP3. They are not in the repository. The first cleanup in a task used the 10 s sample in 6 tasks, 4 s in 2 and 25 s in 2.
- **Measured:** wall time of each step, with the denoiser's model calls, the resampling, `trim_and_normalize` and the WAV write timed separately, and peak resident memory.

### Results

The first cleanup in a fresh task takes 16 to 20 seconds, but almost all of that is the first resample importing librosa from a cold disk: 13.3 to 15.1 s on Graviton3, 17.4 to 17.6 s on Graviton2. The model call itself takes 0.34-0.39 s for ten seconds of audio on Graviton3 and 0.55 s on Graviton2. That import is the first-call cost #167 saw in enhancement jobs.

A plain clone pays the same cost a little later, while Chatterbox loads and conditions on the sample (Chatterbox uses librosa too). After a cleanup, Chatterbox's load and conditioning are about 14 seconds faster. So a cleanup clone does not pay the cold import twice. It only pays it earlier, and the cleanup itself adds about 2 seconds.

**Cleanup steps, first run in a fresh task**

| Step                                         | Graviton3 (7 tasks) | Graviton2 (3 tasks) |
| -------------------------------------------- | ------------------: | ------------------: |
| Copying `deepfilternet/` (4 files, 8 MB)     |         0.40-0.84 s |         0.41-0.55 s |
| Loading DeepFilterNet3 (with `import torch`) |         1.21-1.47 s |         1.64-1.66 s |
| First resample (cold `import librosa`)       |         13.3-15.1 s |         17.4-17.6 s |
| Model call, 10 s sample                      |         0.34-0.39 s |         0.55-0.56 s |
| Model call, 4 s sample                       |              0.16 s |                   - |
| `trim_and_normalize`                         |             0.005 s |             0.006 s |
| Writing the WAV                              |             0.008 s |             0.008 s |
| **Total**                                    |     **15.8-17.4 s** |     **20.0-20.3 s** |
| Total without the librosa import             |           2.0-2.4 s |           2.6-2.8 s |

The 25 s sample was cut to its first ten seconds (10.0 s processed) and took as long as the 10 s one, which confirms the cap.

**Warm runs** (same process, after the clone)

| Sample   | Graviton3 cleanup | Graviton3 model call | Graviton2 cleanup | Graviton2 model call |
| -------- | ----------------: | -------------------: | ----------------: | -------------------: |
| 4 s WAV  |       0.27-0.29 s |          0.14-0.15 s |       0.37-0.38 s |          0.21-0.22 s |
| 10 s WAV |       0.46-0.50 s |          0.33-0.37 s |       0.69-0.71 s |          0.51-0.53 s |
| 10 s MP3 |       0.47-0.53 s |          0.33-0.36 s |       0.69-0.71 s |          0.51-0.53 s |
| 25 s WAV |       0.48-0.52 s |          0.33-0.38 s |       0.68-0.70 s |          0.51-0.53 s |

Warm totals include the `deepfilternet/` listing (about 0.08 s, nothing to copy) and a reload from the page cache (0.04 s).

**The clone around it** (Graviton3; seconds)

| Step                               | Plain clone (10 tasks) | Cleanup clone (7 tasks) |
| ---------------------------------- | ---------------------: | ----------------------: |
| Cleanup, first run                 |                      - |               15.8-17.4 |
| Copying the Chatterbox models      |               7.3-10.7 |                 8.3-9.7 |
| Loading Chatterbox                 |              18.5-19.8 |               14.0-14.8 |
| Conditioning on the sample         |              11.8-12.8 |                 2.3-2.7 |
| **Cleanup, load and conditioning** |          **30.2-32.5** |           **32.3-34.9** |
| Mean                               |                   31.2 |                    33.3 |

On the three Graviton2 tasks (all cleanup clones) Chatterbox loaded in 24.8-25.0 s and conditioned in 3.4-3.5 s. No plain clone landed on Graviton2, so the comparison there rests on the step times above.

Copying the Chatterbox models varies with S3 throughput, not with cleanup: the cleanup's `deepfilternet/` files are already there and are skipped. Generation time depends on the reference sample (a cleaned sample gives slightly different speech) and is not counted. Peak memory was 6.6 GB for a plain clone and 6.7 GB with cleanup, because the denoiser is dropped before Chatterbox loads.

### Estimate

The API adds `ceil(SAMPLE_CLEANUP_STARTUP_SECONDS + min(sampleDurationSeconds, 10) × SAMPLE_CLEANUP_SECONDS_PER_SECOND)` to the CPU clone estimate (`clone-estimate.ts`):

| Constant                            |   Was |    Now | Why                                                                                                                                                                                                                          |
| ----------------------------------- | ----: | -----: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SAMPLE_CLEANUP_STARTUP_SECONDS`    |   `5` |    `4` | Copying and loading DeepFilterNet3 plus trimming and writing took at most 2.5 s (Graviton2). 1.5 s more covers a slower S3 copy and the noise in the clone-to-clone comparison (means 2.1 s apart, single pairs up to 4.6 s) |
| `SAMPLE_CLEANUP_SECONDS_PER_SECOND` | `0.1` | `0.06` | The slower host's model call, 0.056 s per sample second on Graviton2, rounded up. Graviton3 takes 0.035                                                                                                                      |

The cold librosa import is not in the estimate: a plain clone pays it as well, and the CPU clone's fixed cost already covers it. A ten-second sample adds 5 s (`ceil(4 + 0.6)`), and so does a four-second one (`ceil(4.24)`). The measured extra was about 2 s on Graviton3 and 2.6 to 2.8 s on Graviton2.

This relies on Chatterbox importing librosa. If it stops, a plain clone no longer pays the import, cleanup adds all of it (about 14 to 18 s), and the startup constant should be measured again.

### Reproducing

The benchmark script, the launcher and the recordings are not in the repository. Upload the samples and a script that calls the worker's functions in the order above under a test prefix of the samples bucket; start it with `aws ecs run-task` on the deployed task definition and a command override that downloads and runs the script; and read the results from the task's log stream. Delete the test objects and log streams afterwards.

## Quality

Does cleanup make better clones from noisy and music-backed samples, and does it make worse clones from samples that are already clean? Measured in #175 with `apps/voice-inference/scripts/sample_cleanup_eval.py`.

**This uses public proxy data, not real uploads.** Users consented to cloning, not to research, so no upload, result or sample object was used. The samples are studio-quality audiobook readings with noise and music mixed in, which is not the same as a phone recording made in a noisy room (see [Limits](#limits)).

### Data

| Use                | Source                                                                                                                                                | Licence                                                                       |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Speech             | [LibriSpeech](https://www.openslr.org/12) test-clean, from the Hugging Face copy `openslr/librispeech_asr` at revision `71cacbf`                      | CC BY 4.0 (Panayotov et al., 2015; the LibriVox recordings are public domain) |
| Noise              | Wikimedia Commons: "Restaurant ambience", "Shopping mall less crowded", "Group discussion 3" (babble)                                                 | Public domain                                                                 |
| Music              | Wikimedia Commons: "The Entertainer - Scott Joplin" and "Frederic Chopin - Nocturne Eb major Opus 9, number 2" (piano)                                | Public domain                                                                 |
| Speaker similarity | SpeechBrain [`spkrec-ecapa-voxceleb`](https://huggingface.co/speechbrain/spkrec-ecapa-voxceleb) at revision `0f99f2d`                                 | Apache-2.0                                                                    |
| Quality            | DNSMOS P.835 (`sig_bak_ovr.onnx`) and P.808 (`model_v8.onnx`) from [microsoft/DNS-Challenge](https://github.com/microsoft/DNS-Challenge) at `785ab12` | CC BY 4.0 (models); MIT (code)                                                |

The script downloads each file and checks it against a pinned hash or revision. Nothing it downloads or writes is in the repository.

### Method

- **Speakers:** 8 of the 40 test-clean speakers (IDs 61, 260, 1221, 1580, 2961, 4446, 5105, 6829: every third of the 29 speakers with at least two chapters, in ID order).
- **Samples:** for each speaker, 12 s of consecutive utterances from one chapter at 16 kHz, in six conditions: clean; noise at 10, 5 and 0 dB SNR; and piano music at 5 and 0 dB speech-to-music ratio. The noise type (restaurant, mall, babble) and the piece rotate across speakers. That gives 48 samples.
- **Held-out reference:** 20 s of the same speaker from the other chapter, never used for cloning.
- **Cleanup:** the worker's own `prepare_enhancer("denoise")` and `clean_sample_file`, written as a 16-bit WAV as `worker.py` does.
- **Clones:** the worker's `prepare_engine` (Chatterbox Multilingual V3, CPU, default expressiveness and pacing) clones two fixed English sentences from each sample, once from the original and once from the cleaned copy. The two clones in a pair use the same sentence and random seed. That gives 96 pairs (192 clones, 5 to 8 s each).
- **Scores:** cosine similarity between the ECAPA embeddings of each clone and of the speaker's held-out recording, and DNSMOS of each clone, computed as the challenge's `dnsmos_local.py` does. SIG is speech quality, BAK background noise and OVRL overall quality (P.835, 1 to 5), and P808 is overall quality on the P.808 scale.
- **Statistics:** each speaker's two sentences are averaged first, so every condition has 8 paired differences (cleanup minus no cleanup). The interval is a 95% t interval over those 8.

### Results

**Clones.** Differences are cleanup minus no cleanup. Bold intervals exclude zero; the SIG and P808 columns show an interval only where it does.

| Condition    | Similarity, without → with |       Difference (95% CI) | OVRL, without → with |        Difference (95% CI) |    BAK difference (95% CI) | SIG difference |            P808 difference |
| ------------ | -------------------------: | ------------------------: | -------------------: | -------------------------: | -------------------------: | -------------: | -------------------------: |
| Clean        |              0.742 → 0.722 | -0.020 (-0.050 to +0.011) |          3.34 → 3.36 |     +0.02 (-0.11 to +0.15) |     +0.02 (-0.10 to +0.14) |          +0.01 |                      +0.06 |
| Noise, 10 dB |              0.632 → 0.635 | +0.003 (-0.050 to +0.056) |          3.22 → 3.29 |     +0.07 (-0.12 to +0.26) |     +0.15 (-0.08 to +0.39) |          -0.01 | **+0.24 (+0.11 to +0.38)** |
| Noise, 5 dB  |              0.573 → 0.575 | +0.003 (-0.034 to +0.040) |          3.14 → 3.27 | **+0.13 (+0.00 to +0.26)** | **+0.33 (+0.09 to +0.58)** |          -0.04 | **+0.26 (+0.09 to +0.43)** |
| Noise, 0 dB  |              0.508 → 0.512 | +0.005 (-0.059 to +0.069) |          3.01 → 3.25 | **+0.24 (+0.04 to +0.44)** | **+0.41 (+0.21 to +0.61)** |          +0.06 |     +0.14 (-0.02 to +0.30) |
| Music, 5 dB  |              0.637 → 0.638 | +0.001 (-0.024 to +0.027) |          3.18 → 3.28 |     +0.11 (-0.02 to +0.23) | **+0.22 (+0.02 to +0.41)** |          -0.01 |     +0.06 (-0.02 to +0.14) |
| Music, 0 dB  |              0.578 → 0.602 | +0.024 (-0.018 to +0.065) |          3.12 → 3.31 | **+0.19 (+0.02 to +0.37)** | **+0.30 (+0.03 to +0.57)** |          +0.05 |     +0.14 (-0.06 to +0.34) |

For scale: the same speaker's clean sample and held-out recording score 0.85 against each other.

**The samples themselves** (before cloning), for context:

| Condition    | Similarity to held-out, original → cleaned | OVRL, original → cleaned |
| ------------ | -----------------------------------------: | -----------------------: |
| Clean        |                                0.85 → 0.83 |              3.24 → 3.43 |
| Noise, 10 dB |                                0.80 → 0.75 |              2.07 → 3.32 |
| Noise, 5 dB  |                                0.76 → 0.70 |              1.44 → 3.10 |
| Noise, 0 dB  |                                0.69 → 0.61 |              1.18 → 2.77 |
| Music, 5 dB  |                                0.78 → 0.76 |              1.38 → 3.25 |
| Music, 0 dB  |                                0.74 → 0.72 |              1.30 → 3.01 |

What this shows:

- **Noisy and music-backed samples: cleanup makes cleaner clones but not more similar ones.** Clones from cleaned samples have less background (BAK +0.15 to +0.41) and better overall quality (OVRL +0.07 to +0.24); the gain grows as the SNR falls and is significant from 5 dB down for noise and at 0 dB for music. Speaker similarity does not change measurably at any level (differences of +0.001 to +0.024, every interval spans zero). Noise lowers similarity a lot (0.74 clean to 0.51 at 0 dB) and cleanup does not win that back.
- **Chatterbox already suppresses much of the noise by itself.** Even uncleaned, a clone from a 0 dB sample has BAK 3.68, against 1.21 for the sample. Cleanup's effect on the sample is large (OVRL +1.2 to +1.9), its effect on the clone much smaller.
- **Cleanup takes some identity out of the sample.** ECAPA similarity of the cleaned sample to the held-out recording is lower than the original's in every condition (by 0.02 on clean and music samples, 0.05 to 0.08 on noisy ones), while its DNSMOS is far higher.
- **Clean samples: cleanup brings nothing and may cost a little similarity.** DNSMOS of the clones is unchanged (OVRL +0.02). Similarity is 0.020 lower on average, lower for 5 of 8 speakers (by up to 0.08) and in 10 of 16 pairs. With 8 speakers that drop is not statistically significant (the interval runs from -0.050 to +0.011), so this does not show harm, but it rules out any benefit, and the point estimate is in the wrong direction.

### Conclusion

Keep cleanup optional, and do not recommend it for samples that are already clean: on clean speech it gives no quality gain and probably a small loss of speaker similarity. On noisy or music-backed samples it is worth offering for a cleaner-sounding clone, but it does not make the clone sound more like the speaker, and the UI should not claim it does.

Rather than offering cleanup to everyone with the same weight, the app now measures the sample's noise when it is picked and suggests cleanup only when the sample is noisy, leaving it off for clean samples (#189, [below](#choosing-when-to-suggest-cleanup)).

### Limits

- **Proxy data.** Read audiobook speech with synthetic mixing at fixed SNRs. Real uploads add room reverberation, phone and laptop microphones, compression, clipping, music with vocals, and noise that changes over time. DeepFilterNet3 removes stationary noise better than music, and none of the music here has vocals.
- **Small and English only.** 8 speakers, 2 sentences each, one language. Differences of about 0.03 in similarity or 0.1 in OVRL are within the noise of this set.
- **Automatic metrics only.** ECAPA and DNSMOS stand in for listeners; DNSMOS rates the clone's cleanliness, not whether it sounds like the speaker. The blind listening test (#107) is closed, so no listening pairs were added.

A check on real uploads, with users' consent for that purpose, would add realistic recording conditions, other languages, and the case cleanup was built for: a phone sample with a television or café behind it. A small listening test of matched pairs would show whether the DNSMOS gains are audible and whether the similarity drop on clean samples is.

### Reproducing

Run locally (WSL, CPU) in a virtualenv with the worker's `requirements.txt`, the pinned Chatterbox wheel, DeepFilterNet as in the Dockerfile, and `speechbrain==1.0.3`, `onnxruntime` and `pyarrow`:

```sh
python apps/voice-inference/scripts/sample_cleanup_eval.py models --work-dir W   # about 3.3 GB
python apps/voice-inference/scripts/sample_cleanup_eval.py prepare --work-dir W
python apps/voice-inference/scripts/sample_cleanup_eval.py clone --work-dir W --shard 0/2 &
python apps/voice-inference/scripts/sample_cleanup_eval.py clone --work-dir W --shard 1/2
python apps/voice-inference/scripts/sample_cleanup_eval.py score --work-dir W
```

Everything, including library caches, stays under `W`; delete it afterwards. On a 14-thread machine two 4-thread clone processes took 65 minutes for the 192 clones (about 41 s per clone each), and scoring took 4 minutes. More PyTorch threads per process were far slower in WSL, not faster.

## Choosing when to suggest cleanup

The clone form recommends cleanup for noisy samples and says it isn't needed for clean ones (#189), following the [conclusion](#conclusion) above. It never ticks the box itself, because cleanup costs credits: the user opts in.

### Measurement

The browser measures the sample when it is picked, alongside reading its duration and before anything is uploaded (`apps/web/src/lib/sampleNoise.ts`):

1. Decode it with `OfflineAudioContext` at 16 kHz and average the channels. WAVs up to 16 MB and other formats up to 5 MB are decoded; larger files are not measured.
2. Take the first ten seconds, the part cleanup processes.
3. Split it into 32 ms frames (512 samples, Hann window, half overlapping) and sum each frame's FFT power in six bands: 100-300, 300-600, 600-1200, 1200-2400, 2400-4800 and 4800-8000 Hz. Levels are floored at -100 dB, so digital silence stays finite.
4. In each band, take the 95th percentile of the frame levels (speech) minus the 10th (background). In a clean recording the quiet frames of every band are near silent; noise or music fills them.
5. The estimate is the median of the six bands' gaps. Below **31 dB** the sample is noisy.

It needs no model or server, and took 7.7 ms per ten-second sample in Node on the calibration set, on top of the browser's decode. If a recording is silent, shorter than about 0.4 s, too large or can't be decoded, there is no estimate, and the form shows no recommendation.

A broadband version (the 90th minus the 10th percentile of 20 ms frame energies, after a 60 Hz high-pass) was tried first and barely separated the classes: on the 29 speakers below, the lowest clean sample scored 23.0 dB and the highest 0 dB music sample 23.6 dB. Measuring per band and taking the median widened that gap to 5 dB.

### Calibration

The calibration runs the browser's own `estimateSnrDb`, through `sampleNoise.calibration.test.ts`, on the samples that `sample_cleanup_eval.py prepare` builds from public data (see [Data](#data)): the evaluation's 8 speakers, and, to check that the threshold holds beyond them, all 29 test-clean speakers with two chapters (`--speakers 29`, which includes the 8). Each speaker has a clean sample, noise at 10, 5 and 0 dB SNR, and music at 5 and 0 dB.

The requirement, from the evaluation: flag noise at 5 and 0 dB and music at 0 dB as noisy, where cleanup's gain was significant, and leave clean samples unflagged, where it gave none.

**Estimate in dB** (min / mean / max) and samples flagged noisy at 31 dB

| Condition    | 8 speakers (#175)  | Flagged | 29 speakers        | Flagged |
| ------------ | ------------------ | ------: | ------------------ | ------: |
| Clean        | 33.8 / 46.9 / 91.1 |     0/8 | 33.8 / 50.4 / 91.4 |    0/29 |
| Noise, 10 dB | 20.3 / 24.1 / 29.0 |     8/8 | 17.5 / 23.3 / 31.3 |   28/29 |
| Noise, 5 dB  | 16.6 / 20.1 / 24.6 |     8/8 | 13.8 / 19.4 / 27.8 |   29/29 |
| Noise, 0 dB  | 12.5 / 17.0 / 22.2 |     8/8 | 10.3 / 16.2 / 23.7 |   29/29 |
| Music, 5 dB  | 20.6 / 25.9 / 29.3 |     8/8 | 18.0 / 24.9 / 45.0 |   28/29 |
| Music, 0 dB  | 15.4 / 22.4 / 28.2 |     8/8 | 15.4 / 22.7 / 28.8 |   29/29 |

On the 29 speakers the lowest clean sample scores 33.8 dB and the highest required one (0 dB music) 28.8 dB; 31 dB sits between them, about 2.5 dB from each. The 10 dB noise and 5 dB music samples, where cleanup's gain was smaller and mostly not significant, are flagged too (all but one each). That is intended: cleanup still made their clones cleaner (BAK +0.15 and +0.22), and the evaluation found no cost in similarity for any noisy condition.

### Limits of the calibration

The evaluation's caveats apply ([Limits](#limits)). In particular, the clean samples are studio audiobook readings with digital silence between utterances, so real clean phone or laptop recordings, with a room noise floor, will score lower than these, and quiet but steady background noise may be flagged. The margins are a few dB, so a sample near the threshold could go either way; the user can override the suggestion in both directions.

### Reproducing the calibration

```sh
python apps/voice-inference/scripts/sample_cleanup_eval.py prepare --work-dir W                 # the 8 speakers
python apps/voice-inference/scripts/sample_cleanup_eval.py prepare --work-dir W29 --speakers 29
cd apps/web
SAMPLE_NOISE_CALIBRATION_DIR=W/samples npx vitest run src/lib/sampleNoise.calibration.test.ts
```

`prepare` needs only `numpy`, `scipy`, `librosa`, `soundfile` and `pyarrow`, and downloads LibriSpeech test-clean (350 MB) and the Commons recordings. The test is skipped unless `SAMPLE_NOISE_CALIBRATION_DIR` is set (an absolute path); it prints the figures per condition, and `SAMPLE_NOISE_CALIBRATION_OUT=file.json` also writes each sample's estimate. Delete `W` and `W29` afterwards.
