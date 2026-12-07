# Deploy

EchoForge deploys to AWS. Release tags deploy there through the `Deploy (AWS)` workflow.

## Target

| Target  | Status                                                                                   | Guide                  |
| ------- | ---------------------------------------------------------------------------------------- | ---------------------- |
| **AWS** | Supported. Lambda/SQS/DynamoDB/ECS/CloudFront, including optional GPU clones on ECS EC2. | [AWS overview](./aws/) |

## Shared behaviour

- Samples and generated audio are kept outside the API, in object storage with signed upload/download URLs.
- Clone jobs are asynchronous and scale to zero when idle.
- Web sessions give browser tabs short-lived tokens; the browser never holds the API key.
- Job records, sessions and samples are short-lived (about a day).

See [Architecture](/guide/architecture) for the common job flow and diagram.
