# Deploy

EchoForge can be deployed to Google Cloud or AWS. Both targets use the same application code and release tags; `DEPLOY_TARGET` selects which cloud a release deploys to.

## Choose a target

| Target | Best when | Guide |
| --- | --- | --- |
| **Google Cloud** | You want the Cloud Run/Pub/Sub/Firestore/Firebase deployment. It is currently torn down but supported and can be brought back. | [Google Cloud overview](./gcp) |
| **AWS** | You want the Lambda/SQS/DynamoDB/ECS/CloudFront deployment, including optional GPU clones on ECS EC2. | [AWS overview](./aws/) |

## Shared behaviour

- Samples and generated audio are kept outside the API, in object storage with signed upload/download URLs.
- Clone jobs are asynchronous and scale to zero when idle.
- Web sessions give browser tabs short-lived tokens; the browser never holds the API key.
- Job records, sessions and samples are short-lived (about a day) on both clouds.

See [Architecture](/guide/architecture) for the common job flow and cloud-specific diagrams.
