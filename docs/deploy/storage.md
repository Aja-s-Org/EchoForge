# Storage and uploads

::: warning Shelved
The Google Cloud deployment is shelved as of 2026-12-06. It isn't maintained or tested, and may fall behind AWS: accounts, credits and the Chatterbox model will be AWS-only. AWS is the supported deploy target; see [AWS](/deploy/aws/).
:::

Clients upload samples directly to `google_storage_bucket.samples`; the API only signs. The client side is on [Clone a voice](/api/clone-a-voice).

## Signing

- **Uploads:** a five-minute GCS V4 `PUT` that includes `x-goog-content-length-range: 1,<voice_sample_max_bytes>`. The API returns the exact headers to send.
- **Downloads:** results are signed for 15 minutes with a fixed `attachment; filename="<jobId>.wav"`. The API never streams the WAV.

V4 signing on Cloud Run uses the API service account's own `iam.serviceAccounts.signBlob` permission. Terraform enables `iamcredentials.googleapis.com` and grants `roles/iam.serviceAccountTokenCreator` **only on the API's own service account**, not project-wide. So the API can't sign as the Pub/Sub, Scheduler or worker identities.

## CORS

Because the browser uploads straight to the bucket, the bucket's CORS rule lists the web app's origins in `cors_origins`. The default is `http://localhost:4200`, for the [dev server](/components/web-app#run-it); the deployment adds both Firebase Hosting domains. The rule allows `PUT` and `GET` with `Content-Type` and `x-goog-content-length-range`.

On AWS the browser uploads with a multipart `POST`, and Terraform adds the CloudFront domain (and any custom web domain) to the samples bucket's CORS rule automatically; `cors_origins` only holds extra origins such as the dev server. See [Web hosting](./hosting#aws-s3-and-cloudfront).

## Size limit

`voice_sample_max_bytes` (default `52428800`, 50 MiB) is passed to both the API and the clone job as `VOICE_SAMPLE_MAX_BYTES`. The same number sets the signed range, the API's check before queuing, and the worker's check after download. Set it, and `cors_origins`, in `terraform.tfvars`.

## Retention

| What                | Where                                  | Deleted after                                |
| ------------------- | -------------------------------------- | -------------------------------------------- |
| Uploaded samples    | `uploads/` in the samples bucket       | 1 day (bucket lifecycle)                     |
| Generated audio     | `voice_results/` in the samples bucket | 1 day (bucket lifecycle)                     |
| Job documents       | Firestore `voice-jobs`                 | `expiresAt` = created + 24 h (Firestore TTL) |
| Web session records | Firestore                              | the token's `expiresAt` (Firestore TTL)      |

Bucket lifecycle rules and Firestore TTL both run in the background, and Google doesn't promise to act at the exact moment. Objects and documents can outlive their expiry by up to about a day.

In-process cleanup in the API is off on Google Cloud (`VOICE_CLEANUP_ENABLED=false`): the lifecycle rules and TTL are what actually remove data.
