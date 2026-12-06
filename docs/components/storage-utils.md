# Storage utils

`packages/storage-utils` (`@echoforge/storage-utils`) holds the cloud storage signing helpers the API uses. It signs for AWS S3, and still for Google Cloud Storage, which only the shelved Google Cloud deployment uses, with upload size limits that storage itself enforces and downloads saved under a fixed file name.

## Exports

```ts
import {
  getUniversalPresignedUrl,
  getPresignedUpload,
  getPresignedDownload,
} from '@echoforge/storage-utils';
import type {
  PresignedUpload,
  PresignedDownload,
} from '@echoforge/storage-utils';
```

| Function                   | Does                                                                                                                               |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `getPresignedUpload`       | Signs a bounded upload. Returns the URL, HTTP method, expiry, and the exact headers (GCS) or form fields (S3) the client must send |
| `getPresignedDownload`     | Signs a GET with `response-content-disposition`, so the browser saves the result under the job ID                                  |
| `getUniversalPresignedUrl` | The original helper: a plain read or write URL with no enforced size range                                                         |

## Bounded upload

```ts
const upload = await getPresignedUpload(
  'aws', // or 'gcp' (shelved)
  'samples-bucket',
  'uploads/1730000000000-audio.wav',
  Date.now() + 300_000,
  'audio/wav',
  50 * 1024 * 1024
);
```

- **S3** can't enforce a range on a presigned `PUT`, so it uses `createPresignedPost` with `['content-length-range', 1, maxBytes]`. `upload.method` is `POST`, and the client sends every entry of `upload.uploadFields` plus the file as `file`.
- **GCS** (shelved Google Cloud deployment) signs `x-goog-content-length-range: 1,<maxBytes>` as a V4 extension header, so storage rejects empty or oversized bodies. `upload.method` is `PUT`, and the client sends `upload.uploadHeaders` exactly.

The client side is shown in [Clone a voice › Upload the sample](/api/clone-a-voice#_2-upload-the-sample).

## Signed download

```ts
const signed = await getPresignedDownload(
  'aws',
  'samples-bucket',
  'voice_results/abc123.wav',
  Date.now() + 900_000,
  'attachment; filename="abc123.wav"'
);
// signed.downloadUrl, signed.expiresAt
```

## Simple helper (legacy)

```ts
getUniversalPresignedUrl(
  provider: 'aws' | 'gcp',
  bucket: string,
  key: string,
  operation: 'read' | 'write',
  expiresAt: Date | number,
  contentType?: string,
): Promise<string>
```

## Credentials

- **AWS:** `AWS_REGION` (default `us-east-1`), with credentials from the standard provider chain.
- **Google Cloud (shelved):** Application Default Credentials. On Cloud Run the API's service account signs with `iam.serviceAccounts.signBlob`; Terraform enables the IAM Credentials API and grants the account `roles/iam.serviceAccountTokenCreator` on itself only.

Expiry must be in the future. Both `Date` objects and millisecond timestamps are accepted.

## Tests

```bash
npx nx test @echoforge/storage-utils
```

The tests cover GCS signed headers, S3 POST conditions, content disposition and expiry checks, plus the original read and write URLs.
