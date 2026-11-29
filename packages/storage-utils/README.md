# @echoforge/storage-utils

Cloud storage signing helpers shared by EchoForge's API. AWS S3 and Google Cloud
Storage are both supported, with storage-enforced upload size limits and
filename-controlled downloads.

## Exports

```typescript
import {
  getUniversalPresignedUrl,
  getPresignedUpload,
  getPresignedDownload,
} from '@echoforge/storage-utils';
import type { PresignedUpload, PresignedDownload } from '@echoforge/storage-utils';
```

- `getUniversalPresignedUrl` — the original simple string-returning helper for
  read/write URLs without an enforced size range.
- `getPresignedUpload` — signs a bounded upload and returns the URL, HTTP
  method, expiry, and the exact headers (GCS) or form fields (S3) the client
  must send.
- `getPresignedDownload` — signs a GET with `response-content-disposition` so
  the browser downloads the result under the job id.

## Bounded upload

```typescript
const upload = await getPresignedUpload(
  'gcp',                    // or 'aws'
  'samples-bucket',
  'uploads/1730000000000-audio.wav',
  Date.now() + 300_000,
  'audio/wav',
  50 * 1024 * 1024,
);

// GCS: PUT with exactly these headers. Storage enforces the range.
await fetch(upload.uploadUrl, {
  method: upload.method,             // 'PUT'
  headers: upload.uploadHeaders,     // Content-Type + x-goog-content-length-range
  body: audioFile,
});

// S3: multipart POST; upload.method is 'POST' and fields carry the policy.
const form = new FormData();
for (const [key, value] of Object.entries(upload.uploadFields ?? {})) {
  form.append(key, value);
}
form.append('file', audioFile);
await fetch(upload.uploadUrl, { method: upload.method, body: form });
```

GCS signs `x-goog-content-length-range: 1,<maxBytes>` as a V4 extension header,
so empty bodies are rejected by storage. S3 cannot enforce a range on a
presigned PUT, so it uses `createPresignedPost` with
`['content-length-range', 1, maxBytes]`.

## Signed download

```typescript
const signed = await getPresignedDownload(
  'gcp',
  'samples-bucket',
  'voice_results/abc123.wav',
  Date.now() + 900_000,
  'attachment; filename="abc123.wav"',
);
// signed.downloadUrl, signed.expiresAt
```

## Simple helper (legacy)

```typescript
const url = await getUniversalPresignedUrl(
  'aws',
  'samples-bucket',
  'uploads/audio.wav',
  'write',
  Date.now() + 300_000,
  'audio/wav',
);
```

Signature:

```typescript
getUniversalPresignedUrl(
  provider: 'aws' | 'gcp',
  bucket: string,
  key: string,
  operation: 'read' | 'write',
  expiresAt: Date | number,
  contentType?: string,
): Promise<string>
```

## Environment

- `AWS_REGION`: AWS region (default `us-east-1`); credentials come from the
  standard AWS provider chain.
- GCP uses Application Default Credentials. On Cloud Run the API service account
  signs with `iam.serviceAccounts.signBlob`; IAM Credentials API and the
  self-only `roles/iam.serviceAccountTokenCreator` binding are provisioned by
  Terraform.

Expiry must be in the future. Both helpers normalize `Date` and millisecond
timestamps.

## Tests

```bash
npm test
npm run test:coverage
```

Coverage includes GCS signed headers, S3 POST conditions, content disposition,
and expiry validation in addition to the original read/write URL cases.
