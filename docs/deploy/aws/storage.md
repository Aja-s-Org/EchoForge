# AWS storage and uploads

The AWS deployment keeps large files out of the API. Browsers upload samples directly to S3, and workers download inputs/results from S3.

## Buckets

| Bucket | Purpose | Retention |
| --- | --- | --- |
| Samples bucket (`ECHOFORGE_SAMPLES_BUCKET`) | `uploads/`, `voice_samples/`, generated `voice_results/` | S3 lifecycle deletes objects after 1 day |
| Models bucket | Pinned model files staged under `models.json` `bucketPrefix` | Kept until explicitly removed; old prefixes can remain after a model refresh |

Terraform outputs `model_bucket_uri` for staging and worker configuration.

## Direct browser uploads

The API signs a presigned S3 POST for sample uploads. The POST policy enforces `content-length-range` from 1 byte to `VOICE_SAMPLE_MAX_BYTES` (default 50 MiB). S3 cannot enforce that limit the same way on a presigned PUT, so uploads use POST.

The client flow is:

1. Request an upload slot from `POST /api/web/voice/request-upload` or `POST /api/voice/request-upload`.
2. POST the file directly to S3 using the returned fields.
3. Call `POST /api/voice/clone` with the returned sample key.

## Downloads

Generated audio is downloaded with a short-lived presigned GET URL. The API never streams the WAV itself.

## CORS

Because browsers upload directly to the samples bucket, CORS must allow the web origins. Terraform includes the CloudFront distribution domain and any configured custom web domain automatically. `cors_origins` only needs extra origins such as local development servers.

## Size limit

`voice_sample_max_bytes` / `VOICE_SAMPLE_MAX_BYTES` is the same limit used by:

- the presigned POST policy;
- the API check before queueing a clone;
- the worker validation after download.

Keep the Terraform variable and runtime env aligned; Terraform sets the API/worker env.

## Retention

S3 lifecycle and DynamoDB TTL are asynchronous. Objects and records can outlive their nominal expiry by up to about a day.

The AWS path relies on S3 lifecycle and DynamoDB TTL for cleanup, not in-process cleanup.
