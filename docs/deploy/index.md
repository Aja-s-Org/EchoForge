# Deploy

EchoForge deploys to AWS. Releases go there when `DEPLOY_TARGET` is `aws`, the supported value.

The Google Cloud deployment is shelved as of 2026-12-06. Its Terraform, workflow and docs stay in the repo, but they aren't maintained or tested and may fall behind AWS: accounts, credits and the Chatterbox model will be AWS-only. `DEPLOY_TARGET=gcp` still selects it.

## Targets

| Target           | Status                                                                                   | Guide                          |
| ---------------- | ---------------------------------------------------------------------------------------- | ------------------------------ |
| **AWS**          | Supported. Lambda/SQS/DynamoDB/ECS/CloudFront, including optional GPU clones on ECS EC2. | [AWS overview](./aws/)         |
| **Google Cloud** | Shelved and torn down. Cloud Run/Pub/Sub/Firestore/Firebase, kept for reference.         | [Google Cloud overview](./gcp) |

## Shared behaviour

- Samples and generated audio are kept outside the API, in object storage with signed upload/download URLs.
- Clone jobs are asynchronous and scale to zero when idle.
- Web sessions give browser tabs short-lived tokens; the browser never holds the API key.
- Job records, sessions and samples are short-lived (about a day) on both clouds.

See [Architecture](/guide/architecture) for the common job flow and cloud-specific diagrams.
