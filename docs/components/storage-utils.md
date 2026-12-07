# Storage utils

`packages/storage-utils` (`@echoforge/storage-utils`) holds the S3 signing helpers the API uses, with upload size limits that S3 itself enforces and downloads saved under a fixed file name.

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

| Function                   | Does                                                                                                       |
| -------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `getPresignedUpload`       | Signs a bounded upload. Returns the URL, HTTP method, expiry, and the exact form fields the client must send |
| `getPresignedDownload`     | Signs a GET with `response-content-disposition`, so the browser saves the result under the job ID          |
| `getUniversalPresignedUrl` | The original helper: a plain read or write URL with no enforced size range                                 |

## Bounded upload

```ts
const upload = await getPresignedUpload(
  'samples-bucket',
  'uploads/1730000000000-audio.wav',
  Date.now() + 300_000,
  'audio/wav',
  50 * 1024 * 1024
);
```

- **S3** can't enforce a range on a presigned `PUT`, so it uses `createPresignedPost` with `['content-length-range', 1, maxBytes]`. `upload.method` is `POST`, and the client sends every entry of `upload.uploadFields` plus the file as `file`.

The client side is shown in [Clone a voice › Upload the sample](/api/clone-a-voice#_2-upload-the-sample).

## Signed download

```ts
const signed = await getPresignedDownload(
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
  bucket: string,
  key: string,
  operation: 'read' | 'write',
  expiresAt: Date | number,
  contentType?: string,
): Promise<string>
```

## Credentials

- **AWS:** `AWS_REGION` (default `us-east-1`), with credentials from the standard provider chain.

Expiry must be in the future. Both `Date` objects and millisecond timestamps are accepted.

## Tests

```bash
npx nx test @echoforge/storage-utils
```

The tests cover S3 POST conditions, content disposition and expiry checks, plus the original read and write URLs.
