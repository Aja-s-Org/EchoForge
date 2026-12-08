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

## Quality evaluation status

**Pending (#175):** no redistributable, consented reference-sample set was
available for this implementation pass. Do not treat unit tests or synthetic
tones as a speaker-quality evaluation. Issue [#175](https://github.com/Aja-s-Org/EchoForge/issues/175)
tracks comparing cleaned and original references on consented noisy,
music-backed and already clean samples:

- Generate matched clones with and without cleanup.
- Record ECAPA cosine speaker similarity against the original speaker and
  DNSMOS for generated audio.
- Include blinded listening in the #107 study.
- Check that clean reference samples do not regress. If they do, consider
  suggesting cleanup rather than applying it automatically.

Keep evaluation recordings and derived embeddings out of the repository
unless their licences and consent explicitly allow redistribution.
