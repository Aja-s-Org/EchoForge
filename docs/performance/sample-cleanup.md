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

## Credit and time estimates

The selected rate is **0.25 credit seconds per processed sample second**. Only
the first ten seconds count; the quote is rounded up to a whole second and is
at least one credit second when enabled. The quote is reserved with the clone,
then settlement adds the actual denoised duration fee, capped at the quote.
Failure refunds the clone and cleanup reservations.

The API currently adds a provisional six seconds to the CPU clone estimate.
That is based on the standalone denoiser's conservative RTF, not on a
dedicated Graviton measurement. Issue [#175](https://github.com/Aja-s-Org/EchoForge/issues/175)
tracks the AWS timing work that will replace this estimate.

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
