# Using the API

The EchoForge API clones a voice from a short recording. You upload a sample, send the text it should say, and get back a WAV file. Cloning runs as a background job, so every clone is three calls: upload, queue and poll.

All paths are relative to `/api`, for example `https://<host>/api/voice/clone`.

| Page                                 | What it covers                                                      |
| ------------------------------------ | ------------------------------------------------------------------- |
| [Clone a voice](./clone-a-voice)     | The upload, queue, poll and download steps, with code               |
| [Web sessions](./web-sessions)       | How a browser tab gets a short-lived token instead of an API key    |
| [Endpoints](./reference)             | Every public route, its request and its responses                   |
| [Admin routes](./admin) | Monitoring routes for operators |
| [Configuration](./configuration)     | Environment variables the API reads                                 |

## Authentication

Send an API key on every voice route:

```http
Authorization: Bearer <api-key>
```

`Authorization: ApiKey <api-key>` and an `x-api-key: <api-key>` header work too. If both headers are sent, either one being valid is enough.

Only the keys listed in `ECHOFORGE_API_KEYS` are valid. That variable is a comma-separated list, read from Secret Manager when deployed. A `sk_`, `ek_` or `vc_` prefix alone is not a credential, and with the list empty every key is rejected.

| Prefix       | Can use                                                                                                |
| ------------ | ------------------------------------------------------------------------------------------------------ |
| `sk_`        | Every route, including `/voice/admin/*` (permissions `voice.monitor`, `voice.list`, `voice.configure`) |
| `ek_`, `vc_` | The voice routes. Admin routes return `403`                                                            |

API-key clients are exempt from the [voice-consent attestation](./clone-a-voice#voice-consent) that web clones need: whoever holds the key is responsible for having the speaker's permission to clone their voice.

Browser clients never hold an API key. They use a [web-session token](./web-sessions) on browser-safe voice routes. Admin and `clone-with-upload` routes reject web tokens with `401`. The legacy `/voice/process` check needs no credential at all.

The direct storage upload and the signed download are plain cloud-storage URLs. Send no `Authorization` header to them.

## Errors

Errors come back as JSON with a `message`; the exact shape depends on the route and error type. The voice API's generic AWS/internal error response is documented in the [endpoint reference](./reference#error-response).

| Status | Meaning                                                                                                      |
| ------ | ------------------------------------------------------------------------------------------------------------ |
| 400    | Invalid request body or MIME type, a script too long to clone in time, or a job not finished yet             |
| 401    | Missing or invalid API key; a missing, invalid or expired web token; or a web token on an API-key-only route |
| 403    | Turnstile verification failed, or the API key lacks the permission an admin route needs                      |
| 404    | Job not found, or a web session asking for another session's sample or job                                   |
| 413    | Sample larger than `VOICE_SAMPLE_MAX_BYTES`                                                                  |
| 422    | Sample object missing, empty, or stored with an unsupported content type                                     |
| 429    | A rate limit was hit. Includes `Retry-After`                                                                 |
| 500    | Server or inference failure. AWS SDK errors and errors containing an ARN are sanitized as `INTERNAL_ERROR`   |
| 503    | Signing temporarily unavailable, or `/api/web/*` with no web-session signing key configured                  |

## Rate limits

- **Per IP:** `VOICE_CLONING_RATE_LIMIT_REQUESTS_PER_MINUTE` requests a minute (10 by default).
- **Per web session:** two active jobs and ten clones an hour. See [Web sessions › Limits](./web-sessions#limits).
- **Overall:** `VOICE_JOB_MAX_CONCURRENT` caps the clone tasks running at once across everyone.

## Postman

[`apps/backend-api/postman/EchoForge.postman_collection.json`](https://github.com/Aja-s-Org/EchoForge/blob/main/apps/backend-api/postman/EchoForge.postman_collection.json) runs the whole flow plus the negative cases. Set `apiKey` in the collection before running the clone requests.

For AWS, set the collection's base URL to `terraform output -raw web_url` (CloudFront), not `api_function_url`. Direct HTTP requests to the Function URL are rejected; send API-key requests through CloudFront at `/api/...`.
