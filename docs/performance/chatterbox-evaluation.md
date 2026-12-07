# Chatterbox evaluation

A desk review of [Chatterbox](https://github.com/resemble-ai/chatterbox) (Resemble AI) as the replacement for F5-TTS, for #107. #121 already decides the switch; this page records what the switch involves, what to pin, and the risks.

**Decision:** switch to Chatterbox through #121, with no separate benchmark. Chatterbox reuses the F5-TTS timing and routing settings measured in #108, #112 and #104 (see [Measurements](/performance/)), and is only benchmarked if users report slow or failing clones. The blind listening check in #121's "Done when" stays.

## Method

Desk review only, on 2026-12-06: no benchmark, no AWS resources, no GPU runs, no model downloads and no image builds. Everything below comes from these primary sources, read through the GitHub, Hugging Face and PyPI APIs:

| Source                                                                              | Version checked                                                                                                   |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| [`resemble-ai/chatterbox`](https://github.com/resemble-ai/chatterbox) code          | `master` at `ab55923` (2026-11-04, README only). Last code change to `mtl_tts.py`: `3f35dfc` (2026-05-01, V3)     |
| [`chatterbox-tts` on PyPI](https://pypi.org/project/chatterbox-tts/)                | 0.1.7 (2026-03-26), the latest. Only GitHub release/tag: `v0.1.2` (2025-06-13)                                    |
| [`ResembleAI/chatterbox`](https://huggingface.co/ResembleAI/chatterbox) weights     | `5bb1f6ee58e50c3b8d408bc82a6d3740c2db6e18` (2026-06-10): original English and Multilingual V2/V3                  |
| [`ResembleAI/chatterbox-turbo`](https://huggingface.co/ResembleAI/chatterbox-turbo) | `749d1c1a46eb10492095d68fbcf55691ccf137cd` (2025-12-15)                                                           |
| [`resemble-ai/Perth`](https://github.com/resemble-ai/Perth) watermark               | `master` at `ff1c8ac` (2026-09-02), `pyproject` 1.1.0; PyPI `resemble-perth` 1.0.1                                |
| EchoForge                                                                           | `main` at `2869dd0`: `apps/voice-inference` (F5-TTS 1.1.23, `models.json` `models/v1`), API, web, Terraform, docs |

::: warning Chatterbox is unmaintained
The README says that as of August 2026 Chatterbox is "retired research and is no longer maintained". The code stays public under MIT, with no support or updates. Pin exact commits and expect to own any fixes.
:::

## 1. Licence

| Part                                   | Licence                  | Where it says so                                     |
| -------------------------------------- | ------------------------ | ---------------------------------------------------- |
| Chatterbox code                        | MIT (© 2025 Resemble AI) | `LICENSE`, GitHub licence API, `pyproject.toml`      |
| `ResembleAI/chatterbox` weights        | MIT                      | Model card front matter (`license: mit`), not gated  |
| `ResembleAI/chatterbox-turbo` weights  | MIT                      | Model card front matter, not gated                   |
| Perth watermarker (code and its model) | MIT                      | `resemble-perth` `pyproject.toml`, GitHub licence    |
| F5-TTS checkpoint (today)              | CC-BY-NC-4.0             | `apps/voice-inference/models.json`, README, AWS docs |

So yes: the model and watermark lift the CC-BY-NC-4.0 restriction. The MIT notice has to be kept with the code and weights (in the image and the licence notes). Vocos and Whisper (MIT) go away with F5-TTS.

**Llama 3.** The README and model card credit Llama 3 and describe a "0.5B Llama backbone". The code builds that backbone from a hand-written config (`models/t3/llama_configs.py`, `Llama_520M`: 30 layers, hidden size 1024, 16 heads, vocabulary of 8 with custom input layers) through `transformers.LlamaModel`, and loads Resemble's own `t3_*.safetensors`. That shape matches no Meta release (Llama 3.2 1B, for example, has 16 layers and hidden size 2048), so the credit is for the architecture (including `rope_type="llama3"`), not Meta weights. Resemble publishes the weights as MIT. Note this in the #121 PR.

**Dependency licences.** One surprise: `chatterbox-tts` 0.1.7 hard-depends on `pykakasi==2.3.0`, which is **GPL-3.0-or-later**. It's only imported, lazily, for Japanese text (`hiragana_normalize`). Running it in our hosted service doesn't distribute it, but shipping the image or the worker to others would. Since we only offer English and Chinese, install Chatterbox without `pykakasi` (see [Footprint](#_4-footprint)). The other runtime dependencies are permissive: `torch` (BSD-3), `transformers`, `diffusers`, `s3tokenizer`, `gradio` (Apache-2.0), `librosa` (ISC), `conformer`, `spacy-pkuseg`, `resemble-perth` (MIT).

## 2. Inputs

**No reference transcript.** Chatterbox's `generate(text, audio_prompt_path=...)` takes only the clip. Today F5-TTS takes `sampleTranscript` or runs Whisper on the clip (`engine.py` `prepare_reference`, `transcript_for_reference`); both become unnecessary.

**Reference length.** No minimum is enforced for the original or multilingual models. What the code uses (`tts.py`, `mtl_tts.py`):

- the first **6 s** (at 16 kHz) become the speech prompt tokens for the T3 language model (`ENC_COND_LEN`, 150 tokens at 25 per second);
- the first **10 s** (at 24 kHz) condition the S3Gen decoder (`DEC_COND_LEN`);
- the whole clip goes to the voice encoder for the speaker embedding.

Turbo asserts the clip is over 5 seconds, and the README's examples use a 10-second clip. So: **minimum about 5 s, recommended about 10 s of clean speech**; anything past 10 s is ignored except by the speaker embedding. Today F5-TTS clips to about 12 s (`REFERENCE_MAX_SECONDS`), so the guidance to users barely changes, and our 5.3-second standard reference is fine.

**Text per generation.** Each `generate` call stops at `max_new_tokens=1000` speech tokens, which is **40 seconds of speech** (25 tokens per second); the text side allows 2048 tokens. At the 0.094 seconds of speech per character we measured with F5-TTS, that's about 425 characters, and Resemble's own demo apps cap input at **300 characters** (`gradio_tts_app.py`, `multilingual_app.py`). There's no chunking inside Chatterbox: unlike F5-TTS, which batches long text itself (`utils_infer.chunk_text`, sized from the reference), Chatterbox truncates silently at 40 seconds.

**How our worker splits today.** The API (`apps/backend-api/src/config/text-split.ts`) splits only long clones, into at most 4 parts (`VOICE_SPLIT_MAX_PARTS`) for parallel tasks, at sentence ends; a part can still be over 1,000 characters. Inside each part, F5-TTS makes its own batches and joins them with a 0.15-second crossfade, which `assemble.py` copies to join parts. So with Chatterbox, **the worker must chunk each part itself**: split at sentence ends (the same rules as `text-split.ts`: Latin `.!?;:` before whitespace, CJK `。！？；`, then words, then length for long CJK runs) into pieces of at most about 250 to 300 characters, call `generate` once per piece, and join with `assemble.crossfade_join`. The API's part split stays as it is.

Chatterbox also normalises punctuation itself (`punc_norm`: `...`, `:`, `;` and dashes become commas), so pieces shouldn't rely on those characters to end sentences.

## 3. Languages

The API accepts any 2 or 3 letter `language` (`voice-cloning.schemas.ts`, `docs/job-schema.json`, default `en`); the web form and the API docs offer `en` and `zh` (`UploadPanel.tsx` `LANGUAGES`, `docs/api/clone-a-voice.md`). F5-TTS v1 Base was trained on English and Chinese.

| `language` | Original Chatterbox (English) | Turbo (English) | Multilingual V3 |
| ---------- | :---------------------------: | :-------------: | :-------------: |
| `en`       |               ✓               |        ✓        |        ✓        |
| `zh`       |               —               |        —        |        ✓        |
| other      |               —               |        —        | 21 more, below  |

Multilingual V3 supports `ar da de el en es fi fr he hi it ja ko ms nl no pl pt ru sv sw tr zh` (`SUPPORTED_LANGUAGES` in `mtl_tts.py`) through `language_id`. Any other code makes `generate` raise `ValueError`, so the API should check `language` against the list it offers, instead of letting the job fail in the worker.

**Recommended checkpoint: Multilingual V3** (`t3_mtl23ls_v3.safetensors`). It's the only one that keeps `zh`, which we offer today. The original English model and Turbo would drop Chinese; Turbo also ignores `exaggeration` and `cfg_weight` (it logs a warning), so it can't back #121's sliders. The model card advises that the reference clip match `language_id`, or the output takes on the clip's accent; `cfg_weight = 0` reduces that.

## 4. Footprint

**Model files.** Multilingual V3 loads these from `ResembleAI/chatterbox` (`mtl_tts.py` `from_local`):

| File                                   |       Size |
| -------------------------------------- | ---------: |
| `t3_mtl23ls_v3.safetensors`            |    2144 MB |
| `s3gen.pt`                             |    1057 MB |
| `ve.pt`                                |     5.7 MB |
| `Cangjie5_TC.json` (Chinese)           |     1.9 MB |
| `grapheme_mtl_merged_expanded_v1.json` |     0.1 MB |
| `conds.pt` (built-in voice, optional)  |     0.1 MB |
| **Total**                              | **3.2 GB** |

That's close to today's ~3 GB (F5-TTS, Vocos and Whisper turbo), so the 30 GiB Fargate disk and the copy-at-startup design (#104) are unaffected. The repo also holds `s3gen_v3.*`, but the V3 code path still loads `s3gen.pt`. For comparison, the original English model is about 3.2 GB (`t3_cfg.safetensors`, `s3gen.safetensors`) and Turbo about 3 GB.

**Memory.** Resemble publishes no GPU memory figure. The weights are about 3.2 GB in float32; with classifier-free guidance running the T3 model on a batch of two and its KV cache, an estimate is **4 to 7 GB** on the GPU and a similar resident size on CPU. That fits the T4's 16 GB and the 16 GiB Fargate task, with room to spare now that Whisper isn't loaded. Measure it in #121's first deploy.

**Dependency pins** (`chatterbox-tts` 0.1.7 and `master`) against the worker (`requirements.txt`, both Dockerfiles, F5-TTS 1.1.23 wheel):

| Package          | Chatterbox pins                         | Worker today                                             | Conflict                                                                                                      |
| ---------------- | --------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Python           | `>=3.10`; tested on 3.11                | 3.12 (`python:3.12-slim-bookworm`)                       | None                                                                                                          |
| `torch`          | `==2.6.0` (on Python < 3.14)            | latest: CPU index (CPU image), `cu126` index (GPU image) | **Yes**: hard pin to 2.6.0. Pin `torch==2.6.0` from the CPU and `cu126` indexes; both have Python 3.12 wheels |
| `torchaudio`     | `==2.6.0`                               | latest                                                   | **Yes**, as above                                                                                             |
| `torchcodec`     | not used                                | installed for F5-TTS                                     | Drop it: current `torchcodec` doesn't match torch 2.6                                                         |
| `transformers`   | `==5.2.0`                               | whatever F5-TTS pulls                                    | None once F5-TTS goes                                                                                         |
| `numpy`          | `>=1.24,<2` (Python < 3.13)             | `>=1.26`                                                 | Resolves to 1.26.x                                                                                            |
| `gradio`         | `==6.8.0` (demo UI only)                | not installed                                            | Not a conflict, but needless weight. Skip it                                                                  |
| `pykakasi`       | `==2.3.0`, GPL-3.0                      | not installed                                            | Licence: skip it (Japanese only)                                                                              |
| `resemble-perth` | `>=1.0.0` on PyPI; git `master` in repo | not installed                                            | Pin `resemble-perth==1.0.1` from PyPI rather than an unpinned git branch                                      |
| CUDA             | none stated                             | 12.x wheels required (#52: CUDA 13 failed on the driver) | None: `torch==2.6.0+cu126` keeps CUDA 12                                                                      |

**V3 isn't on PyPI.** Multilingual V3 (`t3_model="v3"`) arrived in `3f35dfc` on 2026-05-01, after the 0.1.7 release. So install Chatterbox from a pinned commit, not PyPI: build a wheel from `ab55923` (or `3f35dfc`), as `scripts/f5-tts.mjs` does for F5-TTS today, and install it with `--no-deps` plus an explicit list of the runtime dependencies we need (`torch`, `torchaudio`, `transformers`, `diffusers`, `safetensors`, `librosa`, `s3tokenizer`, `conformer`, `resemble-perth`, `spacy-pkuseg`, `pyloudnorm`, `omegaconf`, `huggingface_hub`). That drops `gradio` and `pykakasi`, and keeps the pins ours.

**Arm64 (Graviton).** Every compiled dependency has a `manylinux_2_28_aarch64` wheel for Python 3.12 on PyPI: `torch` 2.6.0 and `torchaudio` 2.6.0 (CPU), `safetensors` 0.5.3, `tokenizers`, `onnx` (for `s3tokenizer`), `numba`/`llvmlite` and `soxr` (for `librosa`), `spacy-pkuseg` 1.0.2 and `srsly` 2.5.1, `sentencepiece`. The rest are pure Python. No source builds are expected on arm64; confirm with the first image build.

**CPU inference.** Supported: the code takes `device="cpu"` and maps CUDA-saved weights to CPU (`c883726`). On the 4 vCPU / 16 GiB Graviton task it's plausible but unmeasured: the T3 model is autoregressive (25 tokens per second of audio, on a batch of two for guidance) and S3Gen runs 10 flow-matching steps per chunk. Resemble's only CPU figure is for Nano (110M, "3x faster than realtime on 8 CPU cores"), which isn't multilingual. As decided, the CPU task keeps the F5-TTS time model until users report slow or failing clones.

**Offline loading.** Two things fetch from the network at load time, and our worker runs with `HF_HUB_OFFLINE=1`:

- `MTLTokenizer` builds a `ChineseCangjieConverter` at load, for every language. It reads `Cangjie5_TC.json` with `hf_hub_download(cache_dir=<checkpoint dir>)`, so the file must sit in a Hugging Face cache layout inside the checkpoint directory. If it's missing, it only logs a warning and Chinese quality silently drops.
- The same converter calls `spacy_pkuseg.pkuseg()`, which downloads `spacy_ontonotes.zip` from GitHub into `PKUSEG_HOME` (default `~/.pkuseg`) the first time. Download it at image build time and set `PKUSEG_HOME`, or every task start makes a GitHub request and fails if there's no egress.

## 5. Watermark

**How Perth works.** Every Chatterbox model creates `perth.PerthImplicitWatermarker()` and calls `apply_watermark` on each generated clip before returning it. The watermarker is a small neural encoder (weights bundled in the `resemble-perth` package): it takes the clip's magnitude spectrogram, adds a perceptually masked change, and puts the phase back. A matching decoder (`get_watermark`) returns 1.0 for watermarked audio and 0.0 otherwise. It marks audio as Chatterbox-generated; it carries no user or job ID. Resemble says it survives MP3 compression, editing and common manipulations with nearly 100% detection; we haven't verified that.

**Can it be disabled?** There's no switch, but it can be: `generate` always calls `self.watermarker.apply_watermark`, so replacing `model.watermarker` with `perth.DummyWatermarker()` (or editing the code) removes it. If Perth's neural model fails to import, `perth.PerthImplicitWatermarker` is `None` and Chatterbox fails to load, so it fails closed.

**Recommendation: keep it on**, never expose a setting for it, and add a test that asserts the engine uses `PerthImplicitWatermarker`. Each chunk is watermarked before our crossfade, which touches only 0.15 seconds per join.

Suggested wording:

- **Docs** (README, voice inference, AWS overview): "Cloned audio is generated by Resemble AI's Chatterbox model (MIT licence). Every clip carries Resemble's Perth watermark, an inaudible mark that detection tools can use to identify the audio as AI-generated. EchoForge does not remove it."
- **Web app**, under the clone button or next to the result: "Cloned audio contains an inaudible watermark that identifies it as AI-generated."
- **API docs** (`clone-a-voice.md`, the result section): "The result is watermarked with Perth, so it can be identified as AI-generated."

## 6. Controls

`ChatterboxMultilingualTTS.generate` parameters (defaults from `mtl_tts.py`, ranges from Resemble's demo apps, since the README states none):

| Parameter            | Default | Demo range                                  | Effect                                                                                         |
| -------------------- | ------: | ------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `exaggeration`       |     0.5 | 0.25–2.0 ("extreme values can be unstable") | Emotion intensity. Higher is more dramatic, and faster                                         |
| `cfg_weight`         |     0.5 | 0.2–1.0 (multilingual), 0–1.0 (English)     | Guidance strength. Lower is slower and more deliberate; 0 reduces accent carried from the clip |
| `temperature`        |     0.8 | 0.05–5.0                                    | Sampling randomness                                                                            |
| `repetition_penalty` |     1.2 | 1.0–2.0 (English app)                       | Discourages repeated tokens                                                                    |
| `min_p`              |    0.05 | 0–1.0 (English app)                         | Sampler cutoff; 0 disables                                                                     |
| `top_p`              |     1.0 | 0–1.0 (English app)                         | Nucleus sampling; 1.0 disables                                                                 |
| `language_id`        |       — | the 23 codes above                          | Required for the multilingual model                                                            |

So #121's sliders map directly: **Expressiveness → `exaggeration`, default 0.5, range 0.25–2.0**; **Pacing → `cfg_weight`, default 0.5**. For the multilingual model, Resemble's own demo uses **0.2–1.0** for `cfg_weight`, not 0–1; allowing 0 is still useful for a reference clip in another language, so pick 0–1 and test the low end. Keep `temperature` and the samplers at their defaults and don't expose them.

Chatterbox has **no `speed` parameter**. The API takes `speed` (0.5–2.0) and passes it to F5-TTS today, so #121 must decide what it does: ignore it (accepted, documented as having no effect, like `sampleTranscript`), or apply it as a time stretch after generation. The pacing slider covers most of the need.

## 7. Integration checklist for #121

**Worker: `apps/voice-inference/src/voice_inference/engine.py`**

- [ ] Replace `F5Engine` with a `ChatterboxEngine` that loads `ChatterboxMultilingualTTS.from_local(<MODEL_DIR>/chatterbox, device, t3_model="v3")`. Keep the CUDA check, `cpu_limit()` and the lock.
- [ ] Remove `transcript_for_reference`, `REFERENCE_MAX_SECONDS`, `_with_reference_punctuation`, `ProgressHook`, the `utils_infer` thread-pool patch and `_clear_reference_caches`. `prepare_reference` no longer transcribes; it can call `prepare_conditionals` once per clone (or go, with `audio_prompt_path` on the first chunk only).
- [ ] `CloneRequest` gains `language`, `exaggeration` and `cfg_weight`; `sample_transcript` stays but is ignored.
- [ ] Chunk each part's text at sentence ends to at most about 300 characters (port the rules in `text-split.ts`), generate each chunk, report progress per chunk through the existing callback, and join with `assemble.crossfade_join`. Output stays 24 kHz.
- [ ] Keep the Perth watermarker; add a test that it's `PerthImplicitWatermarker`.
- [ ] `config.py`: replace `f5_model`, `ckpt_file`, `vocab_file`, `vocoder_dir` and `hf_home` with the Chatterbox checkpoint directory; set `PKUSEG_HOME`.
- [ ] `worker.py` and `job_schema.py`: pass `exaggeration`, `cfg_weight` and `language` from the job to the engine. `vertex_server.py` imports the engine too; GCP is shelved, so only keep it importing.
- [ ] `tests/test_engine.py` and `conftest.py`: replace the F5-TTS stubs.

**Models: `models.json` and staging**

- [ ] Replace the three entries with one for `ResembleAI/chatterbox` at `5bb1f6ee58e50c3b8d408bc82a6d3740c2db6e18`, `license: mit`, staging `t3_mtl23ls_v3.safetensors`, `s3gen.pt`, `ve.pt`, `grapheme_mtl_merged_expanded_v1.json` and `conds.pt` into `chatterbox/`.
- [ ] Stage `Cangjie5_TC.json` in a Hugging Face cache layout under `chatterbox/` (`models--ResembleAI--chatterbox/snapshots/<rev>/` plus `refs/main`), which `ChineseCangjieConverter` looks up with `cache_dir`. `stage_models.py` has this layout for `huggingface_cache`, but rooted at `huggingface/hub/`; it needs a per-model cache root.
- [ ] Bump `bucketPrefix` to `models/v2`, and update the `$comment` licence note. `scripts/stage-models.sh` only needs its "about 3 GB" comment checked.

**Images: `Dockerfile` (CPU) and `Dockerfile.gpu`**

- [ ] Repurpose the wheel build instead of deleting it: `chatterbox.json` (repository, commit `ab55923…`, sha256) and the `fetch`/`wheel` script and Nx targets, replacing `f5-tts.json`, `scripts/f5-tts.mjs`, `fetch-f5-tts`/`build-f5-tts` and the `deploy-aws.yml` build steps.
- [ ] CPU image: `torch==2.6.0 torchaudio==2.6.0` from the CPU index, then the Chatterbox wheel with `--no-deps` and the explicit dependency list (no `gradio`, no `pykakasi`). Drop `torchcodec`.
- [ ] GPU image: the same from the `cu126` index, keeping the constraints step and the `torch.version.cuda.startswith('12.')` check.
- [ ] Both: download the `spacy_ontonotes` pkuseg model at build time into a fixed `PKUSEG_HOME`. Keep `HF_HUB_OFFLINE=1`. Check the arm64 build of the CPU image (`voice_cpu_architecture = "ARM64"`).
- [ ] Ship the Chatterbox and Perth MIT notices in the image.

**API and web**

- [ ] `exaggeration` (0.25–2.0, default 0.5) and `cfg_weight` (0–1, default 0.5) in `voice-cloning.schemas.ts`, `docs/job-schema.json` and the job store; clamp or reject outside the range.
- [ ] Validate `language` against the offered list. Keep `en` and `zh`; adding more of the 23 is a separate choice.
- [ ] `sampleTranscript` optional and ignored. Decide `speed` (see [Controls](#_6-controls)).
- [ ] Web: the two sliders in `UploadPanel.tsx`, and the watermark line.

**Time estimates: keep the current values**

- [ ] Leave `VOICE_CLONE_STARTUP_SECONDS`/`VOICE_CLONE_SECONDS_PER_CHAR` (AWS: `voice_clone_startup_seconds = 110`, `voice_clone_seconds_per_char = 2.5`), `voice_gpu_startup_seconds = 370`, `voice_gpu_seconds_per_char = 0.035`, `voice_gpu_threshold_seconds = 4500` and the split settings as they are, per the decision above. This replaces #121's "re-benchmark" step; re-measure only if users report slow or failing clones. (Superseded for the AWS CPU rate: the first Chatterbox clones ran about five times faster than estimated, so #158 measured it again; see [Performance](./index#aws-fargate-cpu-with-chatterbox).)
- [ ] The transcribe allowances (`VOICE_CLONE_TRANSCRIBE_SECONDS` 40, `voice_gpu_transcribe_seconds` 10) no longer correspond to work; keeping them only overestimates clones without a `sampleTranscript` by under a minute. Leave or zero them; don't remove the variables in #121.

**Docs and licence warnings**

- [ ] Replace the CC-BY-NC-4.0 lines in `README.md`, `apps/voice-inference/README.md`, `docs/components/voice-inference.md` (also its "F5-TTS version" section), `docs/deploy/aws/index.md`, `docs/guide/overview.md` and the footer in `docs/.vitepress/config.mts` with the MIT notice and the watermark wording above.
- [ ] Update `docs/api/clone-a-voice.md` (`sampleTranscript`, `speed`, the new fields) and `docs/api/configuration.md`.
- [ ] Add a note to [Measurements](/performance/) that the figures are F5-TTS's and carried over to Chatterbox unmeasured.
- [ ] `packages/voice-cloning-addon` still wraps F5-TTS (`f5_tts_wrapper`); decide whether it's in scope.

## Open risks

- **Unmaintained upstream.** No fixes from Resemble. Pin the commit and the Hugging Face revision; we own any patches.
- **Speed is unknown.** The time model is F5-TTS's. If Chatterbox is much slower on the Graviton CPU task, long clones may overrun their estimates, and the GPU threshold (4500) will be wrong. Watch the first clones' durations against their `estimatedTime`.
- **Long-text quality.** Each chunk is generated independently from the same reference, so prosody can shift between chunks. #121's 5,000-character "no audible joins" check covers it.
- **Silent truncation.** A chunk that needs more than 40 seconds of speech is cut off without an error. Keep chunks well under the limit, and consider checking each chunk's duration against its length.
- **Offline Chinese.** A missing `Cangjie5_TC.json` or pkuseg model only logs a warning, so `zh` clones would degrade silently. Add a load-time check.
- **Torch 2.6.0 pin.** It's from January 2025 and won't get new fixes. Changing it means testing Chatterbox against a newer torch ourselves.
- **GPL dependency.** Installing `chatterbox-tts` normally pulls in `pykakasi` (GPL-3.0). Install with `--no-deps`, and add a CI check that it's absent from the image.
- **Accent with `zh`.** A reference clip in a different language from `language` carries its accent into the output; the UI should say the clip should match the language.
