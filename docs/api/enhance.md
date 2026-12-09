# Enhance a recording

Voice enhancement (#162) cleans up a recording without cloning anything: upload it, start an enhancement job, poll it, and download the result. It uses the same upload, job, result and credit endpoints as a [clone](./clone-a-voice); only the start differs.

Four modes:

- `denoise`: [DeepFilterNet3](https://github.com/Rikorose/DeepFilterNet) (MIT or Apache-2.0) removes background noise and keeps the voice.
- `strong_denoise` (#168): MossFormer2_SE_48K (Apache-2.0) for heavier or changing noise. Its conservative default allows recordings up to 8 minutes; the actual CPU time has not yet been measured on the deployed Fargate task. See [Voice enhancement performance](/performance/enhancement#strong-denoise-strong_denoise-mossformer2_se_48k-168).
- `remove_music` (#169): Kimberley Jensen's [Mel-Band RoFormer](https://huggingface.co/KimberleyJSN/melbandroformer) vocal model (MIT) removes background music and keeps the voice. Singing counts as voice, so sung vocals in the music stay. It is much slower than `denoise` on the CPU task (about four times the recording's length), so by default it accepts recordings of up to five minutes and costs a credit second per second; see [Voice enhancement](/performance/enhancement#remove-music).
- `restore` (#170): [Resemble Enhance](https://huggingface.co/ResembleAI/resemble-enhance) (MIT) denoises and regenerates speech detail at 44.1 kHz. Unlike the other modes, its output is generated rather than only filtered; regenerated details may differ from the speaker's original voice. The default CPU estimate permits about 2.5 minutes; see [Voice enhancement performance](/performance/enhancement#restore).

The result is a 16-bit WAV file, 48 kHz unless you ask for another rate, the same length as the recording. More modes may be added later.

## 1. Upload the recording

Ask for an upload with [`POST /voice/request-upload`](./reference#post-voice-request-upload) and post the file to the returned URL, exactly as for a clone's sample. The same formats (WAV, MP3, FLAC, OGG) and the same size limit (`VOICE_SAMPLE_MAX_BYTES`, 50 MB by default) apply. Uploads are deleted after about a day.

A recording has two limits: its file size (50 MB by default) and its length (`maxDurationSeconds` from the estimate). The default limits are one hour for `denoise`, about 8 minutes for `strong_denoise`, five minutes for `remove_music`, and about 2.5 minutes for `restore`; the estimate reports the deployment's actual limit. Uncompressed WAV reaches 50 MB long before an hour: a 48 kHz stereo 16-bit WAV after about 4½ minutes, a 16 kHz mono one after about 27. Send long recordings in a compressed format such as MP3: an hour of speech as a 64 kbps MP3 is about 29 MB. The web app checks the size before it uploads anything.

## 2. Check the estimate (optional)

```http
GET /voice/enhance/estimate?mode=denoise&durationSeconds=93.4
```

```json
{
  "mode": "denoise",
  "durationSeconds": 93.4,
  "estimatedSeconds": 98,
  "creditSeconds": 24,
  "creditRate": 0.25,
  "maxDurationSeconds": 3600,
  "backend": "cpu"
}
```

`estimatedSeconds` is how long the job should take once it starts. `creditSeconds` is how many seconds of audio it takes from the caller's [credits](./credits): the recording's length times `creditRate`, rounded up, at least one. `creditRate` is 0.25 by default (93.4 × 0.25 = 23.35, so 24), configurable with [`VOICE_ENHANCE_DENOISE_CREDIT_RATE`](./configuration#voice-enhancement). `maxDurationSeconds` is the longest recording this deployment enhances. The endpoint reads no state, so the web app calls it as soon as it knows the file's length.

## 3. Start the job

```http
POST /voice/enhance
Content-Type: application/json

{ "audioFile": "uploads/<session>/1733500000000-interview.wav", "mode": "denoise", "durationSeconds": 93.4 }
```

| Body field        | Type   | Required | Notes                                                                                                |
| ----------------- | ------ | -------- | ---------------------------------------------------------------------------------------------------- |
| `audioFile`       | string | yes      | `fileName` from `request-upload`                                                                     |
| `durationSeconds` | number | yes      | The recording's length in seconds. Credits are reserved from it                                      |
| `mode`            | string | no       | `denoise` (the default), `strong_denoise`, `remove_music` or `restore`                                |
| `sampleRate`      | number | no       | Rate of the result: `16000`, `22050`, `24000`, `44100` or `48000` (the default). Resampled from the mode's model rate: 48 kHz for `denoise`/`strong_denoise`; 44.1 kHz for `remove_music`/`restore` |
| `outputFormat`    | string | no       | `wav` (the default and only format)                                                                  |

The answer is `202` with `{ jobId, status: "queued", estimatedTime, creditSeconds }`.

Credits work as for a clone: `creditSeconds` is held when the job is accepted, settled when it finishes to the recording's measured length times the rate, but never more than the quoted `creditSeconds`, and returned in full if it fails. The worker measures the recording itself and fails the job, with nothing charged, if it is more than 5% and a second longer than `durationSeconds`. A web user then sees "This recording is longer than your browser reported. Re-save it (for example as WAV or a constant-bit-rate MP3) and try again."; API-key callers get the worker's `RecordingTooLongError`. Measure an MP3 from its frames (a Xing, Info or VBRI frame count, or every frame header summed), not from the length a player reports: that is only an estimate. Enhancement jobs count towards the same per-tab limits as clones. No voice-consent attestation is needed: nothing is cloned.

## 4. Poll and download

Poll [`GET /voice/jobs/:jobId`](./reference#get-voice-jobs-jobid) as for a clone. An enhancement job's status also has `kind: "enhance"`, `enhancement` (`mode`, `durationSeconds`, `sampleRate` and, when the upload key has one, the recording's `fileName`) and, while the upload is kept, `originalPlaybackUrl`: a listen-only link to the recording as uploaded, for a before/after comparison. That link expires after five minutes; [`GET /voice/results/:jobId/original/playback`](./reference#get-voice-results-jobid-original-playback) signs a fresh one whenever it is needed. Download the result with [`GET /voice/results/:jobId`](./reference#get-voice-results-jobid) or play it with its `/playback` link; anonymous visitors can only listen, as with clones.

Enhancement jobs appear in a signed-in user's [history](./history) next to their clones, with `kind: "enhance"` and `enhancement` (`mode`, `durationSeconds`, `fileName` when known); `textLength` is `0` and `firstLine` empty.
